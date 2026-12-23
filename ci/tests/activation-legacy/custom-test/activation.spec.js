import {test, expect} from '@playwright/test';
import qit from '/qitHelpers';
import fs from 'fs';
import {
    HOOK_RESILIENCE_ENV_KEY,
    attachHookResilienceEvidence,
    buildHookResilienceEvidence,
    buildUnsupportedHookResilienceEvidence,
    classifyHookResilienceEvidence,
    formatHookResilienceOutcome,
    pluginMatchesSut,
    runHookResilienceProbePhase,
} from './hook-resilience.js';
import {trackCheckoutDraftSaves, waitForCheckoutSaves} from './checkout-saves.js';
import {
    buildPluginDeactivationsAnnotation,
    findDeactivatedPlugins,
    formatPluginDeactivations,
    reconcilePluginDeactivations,
} from './plugin-deactivations.js';

test.describe.configure({mode: 'serial'});

const testInfo = JSON.parse(fs.readFileSync('/qitHelpers/test-info.json', 'utf8'));

const sut_slug = testInfo.SUT_SLUG;
const sut_type = testInfo.SUT_TYPE;
const sut_entrypoint = testInfo.SUT_ENTRYPOINT;
const sut_qit_config = testInfo.SUT_QIT_CONFIG;
const plugin_activation_stack = testInfo.PLUGIN_ACTIVATION_STACK;

// Pages to visit is empty by default.
qit.setEnv('addedMenuItems', '[]');
qit.setEnv(HOOK_RESILIENCE_ENV_KEY, '');

// Include console errors in the context.
const ignoredErrors = [
    'the server responded with a status of 403',
    'QM error from JS',
    'Soon, cookies without the "SameSite" attribute',
    'Migrate is installed',
];

/**
 * Hard-coded map of hidden or otherwise less obvious dependencies.
 * Key: plugin slug
 * Value: array of plugin names/labels that must be activated first.
 */
const hiddenDependencies = {
    'woocommerce-accommodation-bookings': ['woocommerce-bookings'],
};

/** @type {array<ConsoleMessage>} */
var consoleLogs = [];

/** @type {array<Error>} */
var webErrors = [];

/** @type {array<Request>} */
var requestsFailed = [];

test.beforeAll(async () => {
    await qit.wp('option update woocommerce_coming_soon no');
    await qit.wp('option update woocommerce_store_pages_only no');
    console.log('Coming soon mode disabled in beforeAll.');
});

test.beforeEach(async ({page, context}) => {
    page.on('console', async (msg) => {
        // Check if the message is in the list of ignored errors
        if (ignoredErrors.some(error => msg.text().includes(error))) {
            return;
        }
        consoleLogs.push(msg);
    });

    /*
    "pagerror" is triggered when an uncaught JavaScript exception is thrown
    during the execution of the test. We use page.pageerror instead of
    context.weberror as the former is presented better in the report.

    @link https://playwright.dev/docs/api/class-page#page-event-page-error
    @link https://playwright.dev/docs/api/class-browsercontext#browser-context-event-request-failed
    @link https://playwright.dev/docs/api/class-consolemessage
     */
    page.on('pageerror', exception => {
        webErrors.push(exception);
        console.log(`Uncaught exception: "${exception.name} - ${exception.message} - ${exception.stack}"`);
    });

    // Listen for failed requests
    context.on('requestfailed', (request) => {
        requestsFailed.push(request);
        console.log(`Request failed: ${request.url()} - ${request.failure().errorText}`);
    });
});

// Take full-page screenshots on failures. Playwright only takes regular page screenshots on failures.
test.afterEach(async ( { page } ) => {
    var consoleLogs = [];
    var webErrors = [];
    var requestsFailed = [];

    if (test.info().status !== test.info().expectedStatus) {
        await test.info().attach('Full-page test failed screenshot', {
            body: await page.screenshot({
                type: 'jpeg',
                fullPage: true,
                timeout: 90000
            }),
            contentType: 'image/jpeg'
        });
    }
});

// QIT_HOOK_RESILIENCE_PARITY_START activation-test-tag
test('Activate Plugins', { tag: [ '@basic', '@host-plan', '@release-smoke' ] }, async ({page}, testInfo) => {
// QIT_HOOK_RESILIENCE_PARITY_END activation-test-tag
    test.setTimeout( 1500000 ); // Increase timeout to 25 minutes.
    
    // Initialize timestamp tracking
    const startTime = Date.now();
    const getElapsedTime = () => `[${((Date.now() - startTime) / 1000).toFixed(2)}s]`;
    
    console.log(`${getElapsedTime()} Starting plugin activation test`);
    
    await qit.loginAsAdmin(page);
    await page.goto('/wp-admin/plugins.php');
    await page.waitForLoadState('networkidle');

    let plugins = await extractPluginsData(page);
    plugins = sortPluginsByDependencies(plugins);
    // QIT_HOOK_RESILIENCE_PARITY_START initial-sut-match
    const initialSutPlugin = plugins.find((plugin) => pluginMatchesSut(plugin, {
        slug: sut_slug,
        entrypoint: sut_entrypoint,
    }));
    // QIT_HOOK_RESILIENCE_PARITY_END initial-sut-match
    
    console.log(`${getElapsedTime()} Found ${plugins.length} plugins to process`);

    const findPluginByNameOrSlug = (identifier) => plugins.find(p => p.name === identifier || p.slug === identifier);
    const isDependencyActive = (identifier) => {
        let dependency = findPluginByNameOrSlug(identifier);

        if (!dependency) {
            console.log(`${getElapsedTime()} Dependency not found: ${identifier}`);
            return false;
        }

        return dependency.isActive;
    }

    let menuBeforeActivatingSUT = [];  // Declare it outside to ensure broader scope
    // QIT_HOOK_RESILIENCE_PARITY_START activation-probe-state
    let hookResilienceBaseline = null;
    let hookResiliencePostActivation = null;
    // QIT_HOOK_RESILIENCE_PARITY_END activation-probe-state

    // A plugin that another one switches off is activated again once, then reported instead of retried.
    const deactivatedEntrypoints = new Set();
    const reactivationAttempts = new Set();
    const pluginDeactivations = [];
    const matchesSut = (plugin) => pluginMatchesSut(plugin, {slug: sut_slug, entrypoint: sut_entrypoint});
    // WordPress only offers the link once a plugin's requirements are active, so it is tracked across the loop.

    // Reads plugins.php again and records what the last activation switched off. Returns how many.
    const refreshPlugins = async (activatedPlugin, activatedSut) => {
        const refreshed = await extractPluginsData(page);
        const deactivated = findDeactivatedPlugins(plugins, refreshed);
        for (const {name, plugin_entrypoint: entrypoint} of deactivated) {
            pluginDeactivations.push({
                name,
                entrypoint,
                afterActivating: activatedPlugin.name,
                afterActivatingSut: activatedSut,
            });
            deactivatedEntrypoints.add(entrypoint);
        }
        plugins = refreshed;

        return deactivated.length;
    };

    // Returns one entry per deactivated plugin, with whether it was active again in the end.
    const reportPluginDeactivations = async () => {
        if (pluginDeactivations.length === 0) {
            return [];
        }
        const reconciled = reconcilePluginDeactivations(pluginDeactivations, plugins);
        const summary = formatPluginDeactivations(reconciled);
        console.log(`${getElapsedTime()} [WARNING] Plugins deactivated during the activation loop:\n${summary}`);
        testInfo.annotations.push(buildPluginDeactivationsAnnotation(reconciled));
        await testInfo.attach('plugin-deactivations.txt', {
            body: Buffer.from(summary),
            contentType: 'text/plain',
        });

        return reconciled;
    };
    let activated = 0;
    let activations = 0;
    console.log(`${getElapsedTime()} Starting activation loop`);

    do {
        activations = 0;
        for (const plugin of plugins.filter(p => !p.isActive && p.canActivate && !reactivationAttempts.has(p.plugin_entrypoint))) {
            if (plugin.dependencies.every(dep => isDependencyActive(dep))) {
                // QIT_HOOK_RESILIENCE_PARITY_START sut-match
                let activating_sut = pluginMatchesSut(plugin, {
                    slug: sut_slug,
                    entrypoint: sut_entrypoint,
                });
                // QIT_HOOK_RESILIENCE_PARITY_END sut-match
                let initialMenuItems = [];

                // QIT_HOOK_RESILIENCE_PARITY_START baseline-probe
                if (activating_sut) {
                    menuBeforeActivatingSUT = await page.evaluate(() =>
                        Array.from(document.querySelectorAll('#adminmenu li a')).map(a => ({
                            url: a.href,
                            display: a.textContent.trim()
                        }))
                    );

                    hookResilienceBaseline = await test.step(
                        'Capture pre-activation global request baseline',
                        async () => runHookResilienceProbePhase(page, 'baseline', sut_entrypoint)
                    );
                }
                // QIT_HOOK_RESILIENCE_PARITY_END baseline-probe

                const reactivating = deactivatedEntrypoints.has(plugin.plugin_entrypoint);
                if (reactivating) {
                    reactivationAttempts.add(plugin.plugin_entrypoint);
                }

                console.log(`${getElapsedTime()} Navigating to the activation link for "${plugin.name}".`);

                // Navigate to the activation link.
                await page.goto(plugin.activationLink);
                await page.waitForLoadState('networkidle');


                /**
                 * Navigate to the plugins page to circumvent redirects to setup wizards.
                 */
                await page.goto('/wp-admin/plugins.php');
                await page.waitForLoadState('networkidle');

                // Go back to plugins list, as the plugin activation might redirect to an onboarding wizard.
                await page.goto('/wp-admin/plugins.php');
                await page.waitForLoadState('networkidle');

                // Poll the DOM until the plugin is active. The page is not reloaded, so a reactivation needs less time.
                try {
                    await expect
                        .poll(async () => {
                            return page.evaluate((pluginName) => {
                                const pluginRow = Array
                                    .from(document.querySelectorAll('#the-list > tr'))
                                    .find(row => row.querySelector('.plugin-title strong')?.textContent === pluginName);

                                // Return true only if the row exists and is NOT "inactive".
                                return !!pluginRow && !pluginRow.classList.contains('inactive');
                            }, plugin.name);
                        }, {
                            timeout: reactivating ? 10_000 : 60_000,
                            message: `The plugin "${plugin.name}" never appeared active in the UI.`,
                        })
                        .toBeTruthy();
                } catch (error) {
                    // The plugin that switched it off keeps doing so. Only the extension under test has to be active.
                    if (!reactivating || activating_sut) {
                        await reportPluginDeactivations();
                        throw error;
                    }
                    console.log(`${getElapsedTime()} "${plugin.name}" was deactivated earlier and could not be activated again.`);
                    // The attempt still ran, so read its effects. Anything it switched off needs another pass.
                    if (await refreshPlugins(plugin, activating_sut) > 0) {
                        activations++;
                    }
                    continue;
                }

                console.log(`${getElapsedTime()} Activated "${plugin.name}" successfully.`);
                
                activations++;
                activated++;

                // Return to plugins page to refresh state
                await page.goto('/wp-admin/plugins.php');
                await page.waitForLoadState('networkidle');

                if (activating_sut) {
                    // QIT_HOOK_RESILIENCE_PARITY_START post-probe-evidence
                    hookResiliencePostActivation = await test.step(
                        'Probe global requests after activating the SUT',
                        async () => runHookResilienceProbePhase(page, 'post_activation', sut_entrypoint)
                    );

                    const hookResilienceEvidence = buildHookResilienceEvidence(
                        {
                            slug: sut_slug,
                            type: sut_type,
                            entrypoint: sut_entrypoint,
                        },
                        hookResilienceBaseline,
                        hookResiliencePostActivation
                    );
                    qit.setEnv(HOOK_RESILIENCE_ENV_KEY, JSON.stringify(hookResilienceEvidence));
                    await attachHookResilienceEvidence(testInfo, hookResilienceEvidence);
                    console.log(formatHookResilienceOutcome(hookResilienceEvidence.outcome));
                    // QIT_HOOK_RESILIENCE_PARITY_END post-probe-evidence

                    const menuAfterActivatingSUT = await page.evaluate(() =>
                        Array.from(document.querySelectorAll('#adminmenu li a')).map(a => ({
                            url: a.href,
                            display: a.textContent.trim()
                        }))
                    );

                    // Create a set of initial URLs for quick lookup
                    const initialUrlsSet = new Set(menuBeforeActivatingSUT.map(item => item.url));

                    // Filter to find truly new items by checking URLs not present initially
                    const menuAddedBySUT = menuAfterActivatingSUT.filter(item =>
                        !initialUrlsSet.has(item.url) && item.url.includes('/wp-admin/')
                    );

                    qit.setEnv('addedMenuItems', JSON.stringify(menuAddedBySUT));
                }

                await refreshPlugins(plugin, activating_sut);
            } else {
                console.log(`${getElapsedTime()} Cannot activate ${plugin.name} yet. Dependencies not met.`);
            }
        }
    } while (activations > 0);

    const leftInactive = (await reportPluginDeactivations()).filter(({reactivated}) => !reactivated);

    // A plugin left switched off is only tolerated when the extension under test ended up active.
    // With none left off, an extension that was never activated still passes, as it always has.
    const sutAfterLoop = plugins.find(matchesSut);
    if (sutAfterLoop && !sutAfterLoop.isActive && leftInactive.length > 0) {
        const cause = leftInactive.map(({name}) => `"${name}"`).join(', ');
        throw new Error(`The plugin "${sutAfterLoop.name}" was not active after the activation loop. Left inactive by another plugin: ${cause}.`);
    }

    // QIT_HOOK_RESILIENCE_PARITY_START unsupported-fallback
    if (sut_type === 'plugin' && !qit.getEnv(HOOK_RESILIENCE_ENV_KEY)) {
        let skipReason = 'The SUT did not pass through the activation probe boundary.';
        if (!initialSutPlugin) {
            skipReason = 'The plugin SUT could not be matched to an installed plugin.';
        } else if (initialSutPlugin.isActive) {
            skipReason = 'The plugin SUT was already active before the activation test.';
        } else if (!initialSutPlugin.canActivate) {
            skipReason = 'The plugin SUT did not expose an activation action.';
        }

        const hookResilienceEvidence = buildUnsupportedHookResilienceEvidence(
            {
                slug: sut_slug,
                type: sut_type,
                entrypoint: sut_entrypoint,
            },
            skipReason
        );
        qit.setEnv(HOOK_RESILIENCE_ENV_KEY, JSON.stringify(hookResilienceEvidence));
        await attachHookResilienceEvidence(testInfo, hookResilienceEvidence);
    }
    // QIT_HOOK_RESILIENCE_PARITY_END unsupported-fallback
    
    console.log(`${getElapsedTime()} Plugin activation test completed. Total activated: ${activated}`);
});

// QIT_HOOK_RESILIENCE_PARITY_START verifier
test('Verify global request resilience', { tag: [ '@basic', '@release-smoke' ] }, async ({}, testInfo) => {
    test.skip(sut_type !== 'plugin', 'The release-smoke hook resilience check currently supports plugin SUTs only.');

    const rawEvidence = qit.getEnv(HOOK_RESILIENCE_ENV_KEY);
    let evidence;

    try {
        evidence = JSON.parse(rawEvidence);
    } catch (error) {
        evidence = buildHookResilienceEvidence(
            {
                slug: sut_slug,
                type: sut_type,
                entrypoint: sut_entrypoint,
            },
            [],
            []
        );
        evidence.evidence_error = error instanceof Error ? error.message : String(error);
    }

    if (evidence.supported === false) {
        await attachHookResilienceEvidence(testInfo, evidence);
        testInfo.annotations.push({
            type: 'qit-outcome',
            description: 'unsupported',
        });
        test.skip(true, evidence.skip_reason || 'The SUT did not pass through the activation probe boundary.');
    }

    evidence.outcome = classifyHookResilienceEvidence(evidence);
    await attachHookResilienceEvidence(testInfo, evidence);

    const summary = formatHookResilienceOutcome(evidence.outcome);
    console.log(summary);

    if (evidence.outcome.status !== 'passed') {
        testInfo.annotations.push({
            type: 'qit-outcome',
            description: evidence.outcome.status === 'baseline_invalid' ? 'inconclusive' : 'regression',
        });
        throw new Error(summary);
    }
});
// QIT_HOOK_RESILIENCE_PARITY_END verifier

/**
 * Sort plugins by dependencies first, dependants second, and SUT last.
 * If some plugin depends on the SUT, we don't push it to last.
 */
function sortPluginsByDependencies(plugins) {
    // 1) Identify the SUT.
    // QIT_HOOK_RESILIENCE_PARITY_START sort-sut-match
    const sutPlugin = plugins.find((plugin) => pluginMatchesSut(plugin, {
        slug: sut_slug,
        entrypoint: sut_entrypoint,
    }));
    // QIT_HOOK_RESILIENCE_PARITY_END sort-sut-match
    const sutName = sutPlugin ? sutPlugin.name : '(No SUT found)';

    // 2) Check if any plugin depends on the SUT.
    let somePluginRequiresSUT = false;
    let requiringPlugins = [];
    if (sutPlugin) {
        requiringPlugins = plugins.filter((p) => ( p.dependencies.includes(sutPlugin.name) || p.dependencies.includes(sutPlugin.slug) ));
        somePluginRequiresSUT = requiringPlugins.length > 0;
    }

    if (somePluginRequiresSUT) {
        console.log(`[INFO] Some plugin(s) depend on the SUT "${sutName}".`);
        requiringPlugins.forEach((rp) => {
            console.log(`[INFO] Plugin "${rp.name}" requires "${sutName}".`);
        });
    }

    // 3) If no other plugin depends on it, remove it now so we can add it last.
    let removedSUT = false;
    let pluginsForSorting = plugins;
    if (sutPlugin && !somePluginRequiresSUT) {
        pluginsForSorting = plugins.filter((p) => p !== sutPlugin);
        removedSUT = true;
    }

    // 4) Sort plugins by dependencies first, dependants second.
    let sorted = [];
    let toBeSorted = pluginsForSorting.slice();
    let changes;

    do {
        changes = false;
        for (let i = 0; i < toBeSorted.length; i++) {
            const plugin = toBeSorted[i];

            // Determine which dependencies are hidden for this plugin
            const hiddenDeps = hiddenDependencies[plugin.slug] || [];

            // Check if all dependencies are satisfied
            const dependenciesSatisfied = plugin.dependencies.every(dep => {
                const matches = sp =>
                    [sp.name.toLowerCase(), sp.slug.toLowerCase()].includes(dep.toLowerCase());

                if (hiddenDeps.includes(dep)) {
                    return sorted.some(matches);
                }
                return sorted.some(matches);
            });

            console.log( `dependenciesSatisfied: ${dependenciesSatisfied} for ${plugin.name}` );

            if (dependenciesSatisfied || plugin.dependencies.length === 0) {
                sorted.push(plugin);
                toBeSorted.splice(i, 1);
                i--;
                changes = true;
            }
        }
    } while (changes && toBeSorted.length > 0);

    // 5) If there's anything left unsorted, it's a circular/unresolved dependency scenario.
    if (toBeSorted.length > 0) {
        console.log(`[ERROR] Unable to order these plugins (circular or unsatisfied dependencies):`);
        toBeSorted.forEach((p) => {
            console.log(` - "${p.name}", depends on: [${p.dependencies.join(', ')}]`);
        });

        console.log( `toBeSorted: ${JSON.stringify(toBeSorted)}` );
        console.log( `sorted: ${JSON.stringify(sorted)}` );
        throw new Error('Unable to resolve all plugin dependencies for sorting.');
    }

    // 6) If we removed the SUT earlier, put it at the end now.
    if (removedSUT) {
        sorted.push(sutPlugin);
    }

    console.log('[INFO] Final sorted plugin list:');
    sorted.forEach((plugin, index) => {
        console.log(
            ` ${index + 1}. "${plugin.name}" (Dependencies: [${plugin.dependencies.join(', ')}])`
        );
    });

    return sorted;
}

/**
 * Grabs plugin data from wp-admin/plugins.php, merges in any known hidden dependencies,
 * and returns the resulting array of plugin objects.
 *
 * The returned objects include:
 * - name: The plugin title
 * - slug: data-slug (e.g. "woocommerce-accommodation-bookings")
 * - plugin_entrypoint: data-plugin (e.g. "woocommerce-accommodation-bookings/woocommerce-accommodation-bookings.php")
 * - isActive: boolean indicating whether the plugin is active
 * - canActivate: boolean indicating whether there's an "Activate" link
 * - activationLink: string with the "Activate" link href (if canActivate is true)
 * - dependencies: array of dependent plugin names
 */
async function extractPluginsData(page) {
    // Wait for plugin rows to appear
    await page.waitForSelector('#the-list > tr[data-plugin]:not(.plugin-update-tr)');

    // 1) Extract the raw plugin data from the DOM
    let plugins = await page.evaluate(() => {
        return Array
            .from(document.querySelectorAll('#the-list > tr[data-plugin]:not(.plugin-update-tr)'))
            .map(row => {
                const nameElement = row.querySelector('.plugin-title strong');
                const activateLinkElement = row.querySelector('.activate a');
                const dependencyElements = Array.from(row.querySelectorAll('.requires a'));

                return {
                    name: nameElement ? nameElement.textContent : 'Unknown Plugin',
                    slug: row.dataset.slug,
                    plugin_entrypoint: row.dataset.plugin,
                    isActive: !row.classList.contains('inactive'),
                    canActivate: activateLinkElement !== null,
                    activationLink: activateLinkElement ? activateLinkElement.href : null,
                    dependencies: dependencyElements.map(link => link.textContent || 'Unknown Dependency')
                };
            });
    });

    // 2) Merge in hidden dependencies using the slug as the key
    plugins.forEach(plugin => {
        if (hiddenDependencies[plugin.slug]) {
            // Avoid duplicates by using a Set
            plugin.dependencies = [
                ...new Set([
                    ...plugin.dependencies,
                    ...hiddenDependencies[plugin.slug]
                ])
            ];
        }
    });

    // Return the final list
    return plugins;
}

test('Visit wp-admin pages added by the plugin', { tag: [ '@basic' ] }, async ({page, baseURL}, testInfo) => {
    test.setTimeout( 180000 ); // 3 minutes
    let counter = 0;
    const visitedPages = [];
    var debugLog = [];
    var pageVisitErrors = [];

    var pagesToVisit = JSON.parse(qit.getEnv('addedMenuItems'));

    /**
     * Example:
     *
     * {
     *   "activation": {
     *     "skipVisitPages": [
     *       "/wp-admin/admin.php?page=automatewoo-data-upgrade",
     *       "/wp-admin/admin.php?page=automatewoo-preview"
     *     ],
     *     "visitPages": {
     *       "Dashboard": "/wp-admin/admin.php?page=automatewoo"
     *     }
     *   }
     * }
     */

    if (sut_qit_config && sut_qit_config.activation) {
        // Handle "visitPages".
        if (sut_qit_config.activation.visitPages && typeof sut_qit_config.activation.visitPages === 'object') {
            for (const pageKey in sut_qit_config.activation.visitPages) {
                if (sut_qit_config.activation.visitPages.hasOwnProperty(pageKey)) {
                    let pagePath = sut_qit_config.activation.visitPages[pageKey];
                    let cleanBaseURL = baseURL.endsWith('/') ? baseURL.slice(0, -1) : baseURL;
                    let cleanPagePath = pagePath.startsWith('/') ? pagePath.slice(1) : pagePath;
                    let fullURL = cleanBaseURL + '/' + cleanPagePath;

                    console.log(`Adding ${pageKey} to the list of pages to visit.`);

                    pagesToVisit.push({
                        url: fullURL,
                        display: pageKey
                    });
                } else {
                    console.log(`Skipped processing for ${pageKey}: not a direct property.`);
                }
            }
        } else {
            console.log("Visit pages object does not exist or is not an object.");
        }

        // Handle "skipVisitPages".
        if (sut_qit_config.activation.skipVisitPages && Array.isArray(sut_qit_config.activation.skipVisitPages)) {
            for (const skipVisit of sut_qit_config.activation.skipVisitPages) {
                pagesToVisit = pagesToVisit.filter(page => {
                    const shouldSkip = page.url.includes(skipVisit);
                    if (shouldSkip) {
                        console.log(`Skipping ${page.display}`);
                    }
                    return !shouldSkip;
                });
            }
        }
    }

    for (const addedMenuItem of pagesToVisit) {
        if (visitedPages.includes(addedMenuItem.url)) {
            console.log(`Skipping ${addedMenuItem.display} as it was already visited.`);
            continue;
        }
        await test.step(`Visit ${addedMenuItem.display}`, async () => {
            await qit.loginAsAdmin(page);

            debugLog = await qit.individualLogging('start');
            debugLog = debugLog.split('\n');

            consoleLogs = [];
            webErrors = [];
            requestsFailed = [];
            debugLog = [];
            pageVisitErrors = [];

            console.log(`Navigating to ${addedMenuItem.url}`);
            const timeBefore = Date.now();
            await page.goto(addedMenuItem.url);
            const timeToPageLoad = Date.now() - timeBefore;

            // Pages that embed the block editor (or long-poll, or send analytics beacons) may
            // never go network-quiet even though they loaded fine. The idle wait only exists to
            // let the page settle before we capture logs and a screenshot, so a timeout here is
            // recorded in the Timings attachment rather than failing the test.
            let reachedNetworkIdle = true;
            try {
                await page.waitForLoadState('networkidle', {timeout: 20000}); // Give it 20 seconds.
            } catch (error) {
                reachedNetworkIdle = false;
                console.log(`Page did not reach network idle within 20s: ${addedMenuItem.url}`);
            }
            const timeToNetworkIdle = Date.now() - timeBefore;

            debugLog = await qit.individualLogging('stop');
            debugLog = debugLog.split('\n');

            consoleLogs.forEach(log => {
                if (log.type() === 'error' || log.type() === 'warning') {
                    pageVisitErrors.push(`Console ${log.type()}: ${log.text()}`);
                }
            });
            webErrors.forEach(error => {
                pageVisitErrors.push(`Uncaught exception: "${error.name} - ${error.message} - ${error.stack}"`);
            });
            requestsFailed.forEach(request => {
                pageVisitErrors.push(`Request failed: ${request.url} ${request.failure().errorText}`);
            });

            // addedMenuItem.url is something like: "http://qitenvnginx66e186886c79e/wp-admin/admin.php?page=automatewoo-preview"
            // Remove the domain, like this: "/wp-admin/admin.php?page=automatewoo-preview"
            const urlObject = new URL(addedMenuItem.url);
            const pathWithQuery = urlObject.pathname + urlObject.search;

            // Remove empty lines from debugLog
            debugLog = debugLog.filter(line => line.trim() !== '');

            // Prefix with counter so that it keeps the order by which the pages were accessed.
            // eg: 01 AutomateWoo Preview.
            await qit.attachScreenshot(counter.toString().padStart(2, '0') + ' ' + addedMenuItem.display, {
                'Title': [addedMenuItem.display],
                'URL': [pathWithQuery],
                'Timings': [
                    `Time to page load: ${timeToPageLoad / 1000}s`,
                    reachedNetworkIdle
                        ? `Time to network idle: ${timeToNetworkIdle / 1000}s`
                        : 'Did not reach network idle within 20s (page kept making network requests)'
                ],
                'PHP Debug Log': debugLog,
                'JavaScript Console Log': pageVisitErrors,
            }, page, testInfo);

            // Assertion to ensure the body tag is present and loaded
            const bodyHandle = await page.$('body');
            expect(bodyHandle).toBeTruthy();

            // Further checks can be made to ensure the body has content
            const bodyContent = await page.evaluate(body => body.innerHTML, bodyHandle);
            expect(bodyContent.length).toBeGreaterThan(0);

            // There should be no "Fatal Error" in the debug log.
            expect(debugLog.join('\n'), 'There was a fatal error in the debug log').not.toContain('Fatal error');

            visitedPages.push(addedMenuItem.url);

            counter++;
        });
    }
});

test('Activate Theme', { tag: [ '@basic', '@host-plan'] }, async ({page}) => {
    test.setTimeout(120000);
    // If SUT TYPE is not "theme", skip.
    if (sut_type !== 'theme') {
        return;
    }

    await qit.loginAsAdmin(page);
    await page.goto('/wp-admin/themes.php');

    // Check if the "Install Parent Theme" link is visible and clickable
    const parentThemeLink = page.locator('a:has-text("Install Parent Theme")');
    if (await parentThemeLink.isVisible()) {
        console.log('Parent theme installation required. Installing now.');
        await parentThemeLink.click();
        // Confirm installation and navigate back to the themes page
        await page.waitForLoadState('networkidle');
        await page.goto('/wp-admin/themes.php');
    }

    // Find the theme with the matching SUT slug and attempt to activate it
    const themeSelector = `.theme[data-slug="${sut_slug}"] .theme-actions .activate`;
    const activateButton = page.locator(themeSelector);

    // Ensure the theme activation button is visible
    if (await activateButton.isVisible()) {
        await activateButton.click();
        console.log(`Activated the theme: ${sut_slug}`);

        /**
         * Navigate to the theme page to circumvent redirects to setup wizards.
         */
        await page.waitForLoadState('networkidle');
        await page.goto('/wp-admin/themes.php');

        // Optionally, add an assertion to confirm that the theme is active
        const activeThemeSelector = `.theme.active[data-slug="${sut_slug}"]`;
        await expect(page.locator(activeThemeSelector)).toBeVisible();
        console.log(`Confirmation: ${sut_slug} is now the active theme.`);
    } else {
        console.log(`Error: Activation button for theme '${sut_slug}' not found or not visible.`);
        throw new Error(`Activation button for theme '${sut_slug}' not found or not visible.`);
    }
});

test('Setup Local Pickup', { tag: [ '@basic' ] }, async ({ page }) => {
    await qit.loginAsAdmin(page);
    await page.goto('/wp-admin/admin.php?page=wc-settings&tab=shipping&section=pickup_location');
    await page.getByLabel('Enable local pickup').check();
    await page.getByRole('button', { name: 'Add pickup location' }).click();
    await page.getByLabel('Location name').click();
    await page.getByLabel('Location name').fill('Local Pickup');
    await page.getByPlaceholder('Address').click();
    await page.getByPlaceholder('Address').fill('3 QIT Way');
    await page.getByPlaceholder('City').click();
    await page.getByPlaceholder('City').fill('San Francisco');
    await page.getByPlaceholder('Postcode / ZIP').click();
    await page.getByPlaceholder('Postcode / ZIP').fill('94016');
    await page.getByRole('button', { name: 'Done' }).click();
    await page.getByRole('button', { name: 'Save changes' }).click();

});

test('Set up Cash On Delivery Payment Method', { tag: [ '@basic' ] }, async ({ page }) => {
    test.setTimeout(120000);
    await qit.loginAsAdmin(page);
    await page.goto('/wp-admin/admin.php?page=wc-settings&tab=checkout&section=cod');
    await page.waitForLoadState('networkidle');

    const versionResponse = await qit.wp('plugin get woocommerce --field=version');
    const woocommerceVersion = versionResponse.stdout.trim();
    const [major, minor] = woocommerceVersion.split('.');
    const isVersion99OrHigher = (parseInt(major) > 9) || (parseInt(major) === 9 && parseInt(minor) >= 9);

    // Higher than 9.9.0
    if (isVersion99OrHigher) {

        const isAlreadyChecked = await page.getByLabel('Enable cash on delivery payments').isChecked();

        console.log( `isAlreadyChecked: ${isAlreadyChecked}` );
        
        if (isAlreadyChecked) {
            console.log(`Cash on delivery already enabled, skipping setup steps`);
            return;
        }
        
        console.log( 'Setting up Cash on Delivery' );
        await page.getByLabel('Enable cash on delivery payments').check();
        await page.getByLabel('Accept for virtual orders').uncheck();
        await page.getByLabel('Enable for shipping methods').fill('Local pickup');
        // Select the "Local pickup" option strictly and avoid resolving to multiple elements.
        await page.getByRole('checkbox', { name: /^Local pickup$/ }).check();
        await page.waitForLoadState('domcontentloaded');
        await waitForDomStability(page, 1000); // Wait until the DOM stops changing.
        // Wait for an additional 2 seconds because this is very flaky. It's not a good pattern, it's needed here.
        await page.waitForTimeout(2000);
        // Exit the shipping method dropdown for the save changes button to be visible.
        await page.keyboard.press('Escape');
        await page.getByRole('button', { name: 'Save changes' }).click();
        await expect(page.locator('.components-snackbar__content')).toHaveText('Settings updated successfully');
        console.log( 'Cash on Delivery setup complete' );
    } else {
        // Less than 9.9.0
        console.log('Using older version of WooCommerce, using legacy method to set up COD.');
        await page.getByLabel('Enable/Disable').check();
        await page.getByLabel('Accept COD if the order is').uncheck();
        await page.getByPlaceholder('Select shipping methods').click();
        await page.locator('li[aria-label*=\'Local pickup\']').click();
        await page.waitForLoadState('domcontentloaded');
        await waitForDomStability(page, 1000); // Wait until the DOM stops changing.

        // Wait for an additional 2 seconds because this is very flaky. It's not a good pattern, it's needed here.
        await page.waitForTimeout(2000);

        await page.getByRole('button', { name: 'Save changes' }).click();
        await expect(page.locator('#mainform')).toContainText('Your settings have been saved.');
    }
});

async function waitForDomStability(page, stabilityThreshold = 500) {
    await page.evaluate((stabilityThreshold) => {
        return new Promise((resolve) => {
            let lastMutationTime = Date.now();
            const observer = new MutationObserver(() => {
                lastMutationTime = Date.now();
            });
            observer.observe(document.body, { attributes: true, childList: true, subtree: true });

            const interval = setInterval(() => {
                if (Date.now() - lastMutationTime > stabilityThreshold) {
                    observer.disconnect();
                    clearInterval(interval);
                    resolve();
                }
            }, 100);
        });
    }, stabilityThreshold);
}

test('Create a Product', { tag: [ '@basic' ] }, async ({ page }) => {

    test.setTimeout(120000);
    await qit.loginAsAdmin(page);
    await page.goto('/wp-admin/post-new.php?post_type=product');
    await page.locator('input[name="post_title"]').fill('Test Product');
    await page.frameLocator('#content_ifr').locator('#tinymce').click();
    await page.frameLocator('#content_ifr').locator('#tinymce').fill('Test Product');
    await page.locator( 'li.general_options' ).click();
    await page.locator('#_regular_price').click();
    await page.locator('#_regular_price').fill('10');

    // Wait for the Publish button to NOT have the 'disabled' class
    await page.waitForFunction(() => {
        const publishButton = document.querySelector('#publish');
        return publishButton && !publishButton.classList.contains('disabled');
    }, {timeout: 60000});

    await page.getByRole('button', { name: 'Publish', exact: true }).click();
    await expect(page.locator('#post-status-display')).toContainText('Published');
    await expect(page.frameLocator('#content_ifr').getByRole('paragraph')).toContainText('Test Product');
});

test('Create a Simple Order', { tag: [ '@basic' ] }, async ({ page }) => {

    test.slow();
    await qit.loginAsAdmin(page);
    await page.goto( 'wp-admin/admin.php?page=wc-orders&action=new' );

    await page
        .locator( '#order_status' )
        .selectOption( 'wc-processing' );

    // Enter billing information
    await page
        .getByRole( 'heading', { name: 'Billing Edit' } )
        .getByRole( 'link' )
        .click();
    await page
        .getByRole( 'textbox', { name: 'First name' } )
        .fill( 'Bart' );
    await page
        .getByRole( 'textbox', { name: 'Last name' } )
        .fill( 'Simpson' );
    await page
        .getByRole( 'textbox', { name: 'Company' } )
        .fill( 'Kwik-E-Mart' );
    await page
        .getByRole( 'textbox', { name: 'Address line 1' } )
        .fill( '742 Evergreen Terrace' );
    await page
        .getByRole( 'textbox', { name: 'City' } )
        .fill( 'Springfield' );
    await page
        .getByRole( 'textbox', { name: 'Postcode' } )
        .fill( '12345' );
    await page
        .getByRole( 'textbox', { name: 'Select an option…' } )
        .click();
    await page.getByRole( 'option', { name: 'Florida' } ).click();
    await page
        .getByRole( 'textbox', { name: 'Email address' } )
        .fill( 'elbarto@example.com' );
    await page
        .getByRole( 'textbox', { name: 'Phone' } )
        .fill( '555-555-5555' );
    await page
        .getByRole( 'textbox', { name: 'Transaction ID' } )
        .fill( '1234567890' );

    // Enter shipping information
    await page
        .getByRole( 'heading', { name: 'Shipping Edit' } )
        .getByRole( 'link' )
        .click();
    page.on( 'dialog', ( dialog ) => dialog.accept() );
    await page
        .getByRole( 'link', { name: 'Copy billing address' } )
        .click();
    await page
        .getByPlaceholder( 'Customer notes about the order' )
        .fill( 'Only asked for a slushie' );

    // Add a product
    await page.getByRole( 'button', { name: 'Add item(s)' } ).click();
    await page
        .getByRole( 'button', { name: 'Add product(s)' } )
        .click();
    // This spec runs against several WooCommerce versions. From 11.2 the modal
    // opens the product search itself, and clicking it again would close it.
    // Older versions need the click.
    const productSearch = page.locator( '.select2-container--open .select2-search__field' );
    try {
        await productSearch.waitFor( { state: 'visible', timeout: 5000 } );
    } catch ( error ) {
        await page
            .locator( '.wc-backbone-modal' )
            .getByRole( 'combobox', { name: 'Search for a product…' } )
            .click();
    }
    await productSearch.fill( 'Test' );
    await page
        .getByRole( 'option', { name: 'Test Product' } )
        .click();
    await page.locator( '#btn-ok' ).click();

    // Wait for the order totals to be updated
    await expect(page.locator('.wc-order-totals').first()).toContainText('$10.00', { timeout: 60000 });

    // Create the order
    await page.getByRole( 'button', { name: 'Create' } ).click();

    await expect( page.locator( 'div#message.updated.notice.notice-success' ) ).toContainText(
        'Order updated.'
    );

    // Confirm the details
    await expect(
        page.getByText(
            'Billing Edit Load billing address Bart SimpsonKwik-E-Mart742 Evergreen'
        )
    ).toBeVisible();
    await expect(
        page.getByText(
            'Shipping Edit Load shipping address Copy billing address Bart SimpsonKwik-E-'
        )
    ).toBeVisible();
    await expect(
        page.locator( 'table' ).filter( { hasText: 'Paid: $10.00' } )
    ).toBeVisible();
});

test('Add Product Cart', async ({ page }) => {
    test.setTimeout(120000);
    await page.goto('/shop');
    await page.locator('a[href*="product/test-product"]').first().click();

    await expect(
        page.locator('h1.product_title, h1.wp-block-post-title, h2.wp-block-post-title')
    ).toContainText('Test Product');

    await page.getByRole('button', { name: 'Add to cart' }).click();
    await page.waitForLoadState('networkidle');

    await page.goto('/cart');
    await expect(page.locator('.wc-block-components-product-name')).toContainText('Test Product');
    await expect(page.locator('td.wc-block-cart-item__total .wc-block-formatted-money-amount')).toContainText('$10.00');
    await expect(page.locator('.wc-block-components-totals-item__value > span')).toContainText('$10.00');
});

test('Can Place Order', async ( { page } ) => {
    test.setTimeout(120000);

    // Add a product to the cart
    await page.goto('/shop');
    await page.locator('a[href*="product/test-product"]').first().click();
    await page.waitForURL('**/product/**');
    await page.getByRole('button', { name: 'Add to cart' }).click();
    await page.waitForTimeout( 1000 );
    await page.waitForLoadState('networkidle' );

    // Do not reload here. The checkout selects a shipping rate as it loads, and a
    // reload that overlaps that request makes WooCommerce 11.3+ answer the new
    // page with "Your cart changed during checkout" instead of the order summary.
    await page.goto('/checkout');
    await page.waitForLoadState('networkidle');

    // to avoid flakiness, sometimes the email address is not filled
    // WooCommerce 11.2+ renders the order summary twice when the checkout is
    // narrower than 920px. The first copy is the visible one.
    await page
        .locator(
            '.wc-block-components-order-summary-item__individual-prices'
        )
        .first()
        .waitFor( { state: 'visible' } );
    await page.locator( '#email' ).click();
    await page.locator( '#email' ).fill( 'elbarto@example.com' );
    await expect( page.locator( '#email' ) ).toHaveValue(
        'elbarto@example.com'
    );

    // fill billing details
    await page
        .getByRole( 'group', { name: 'Billing address' } )
        .getByLabel( 'First name' )
        .fill( 'Bart' );
    await page
        .getByRole( 'group', { name: 'Billing address' } )
        .getByLabel( 'Last name' )
        .fill( 'Simpson' );
    await page
        .getByRole( 'group', { name: 'Billing address' } )
        .getByLabel( 'Address', { exact: true } )
        .fill( '742 Evergreen Terrace' );
    await page
        .getByRole( 'group', { name: 'Billing address' } )
        .getByLabel( 'City' )
        .fill( 'Springfield' );
    await page
        .getByRole( 'group', { name: 'Billing address' } )
        .getByLabel( 'ZIP Code' )
        .fill( '94016' );

    const draftSaves = trackCheckoutDraftSaves( page );
    await page.getByLabel( 'Add a note to your order' ).check();
    await page.locator( 'div.wc-block-checkout__add-note > textarea' ).fill( 'This is to avoid flakiness' );

    await waitForCheckoutSaves( page, draftSaves );
    await page.getByRole( 'button', { name: 'Place order' } ).click();

    await page.waitForURL('**/order-received/**', { timeout: 60000 });

    await expect(
        page.getByText( 'Your order has been received' )
    ).toBeVisible();
});

test('Deactivate Plugin', { tag: [ '@basic', '@host-plan' ] }, async ( { page } ) => {
    test.setTimeout(120000);
    if (sut_type !== 'plugin') {
        return;
    }

    if ( sut_slug === 'woocommerce' ) {
        console.log( `Skipping deactivation of WooCommerce.` );
        return;
    }

    await qit.loginAsAdmin(page);
    await page.goto('/wp-admin/plugins.php');

    try {
        // Try to click the deactivate link.
        await page.locator(`tr[data-plugin="${sut_entrypoint}"] .deactivate a`).click();
        await expect(page.locator('#message.notice')).toContainText('Plugin deactivated.', { timeout: 10000 });
    } catch (error) {
        console.error('UI deactivation failed, resorting to CLI:', error);
        // If UI fails, try deactivating via WP CLI.
        // This can happen with plugins that adds deactivation survey pop-ups.
        await qit.wp(`plugin deactivate ${sut_slug}`);
        await page.goto('/wp-admin/plugins.php');
        await expect(page.locator(`tr[data-plugin="${sut_entrypoint}"] .deactivate`)).toHaveCount(0);
    }
});


test('Activate Other Theme', { tag: [ '@basic' ] }, async ( { page } ) => {
    if (sut_type !== 'theme') {
        return;
    }

    await qit.loginAsAdmin(page);
    await page.goto('/wp-admin/themes.php');
    const otherTheme = await page.locator('.theme:not(.active)').first();
    await otherTheme.hover();
    await otherTheme.locator('.activate').click();
    await expect(page.locator('#message2.notice')).toContainText('New theme activated.');
});
