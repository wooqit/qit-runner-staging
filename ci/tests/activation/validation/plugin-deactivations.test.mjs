import assert from 'node:assert/strict';
import test from 'node:test';

import {
    PLUGIN_DEACTIVATIONS_ANNOTATION,
    buildPluginDeactivationsAnnotation,
    findDeactivatedPlugins,
    formatPluginDeactivations,
    reconcilePluginDeactivations,
} from '../test-package/tests/plugin-deactivations.js';

const row = (plugin_entrypoint, isActive) => ({name: plugin_entrypoint, plugin_entrypoint, isActive});

// Google Analytics Pro deactivates the free Google Analytics plugin on every admin request.
test('finds only the plugins that were active and no longer are', () => {
    const before = [row('free/free.php', true), row('other/other.php', true), row('pro/pro.php', false), row('idle/idle.php', false)];
    const cases = [
        ['another plugin was switched off', [row('free/free.php', false), row('other/other.php', true), row('pro/pro.php', true), row('idle/idle.php', false)], ['free/free.php']],
        ['nothing changed but the activation', [row('free/free.php', true), row('other/other.php', true), row('pro/pro.php', true), row('idle/idle.php', false)], []],
        ['an active plugin left the list', [row('other/other.php', true), row('pro/pro.php', true)], ['free/free.php']],
    ];

    for (const [label, after, expected] of cases) {
        assert.deepEqual(findDeactivatedPlugins(before, after).map(plugin => plugin.plugin_entrypoint), expected, label);
    }
});

// A plugin switched off again after its one retry is reported with what switched it off last.
test('keeps one entry per plugin, from its last deactivation, and says whether it was active at the end', () => {
    const event = (entrypoint, afterActivating) => ({name: entrypoint, entrypoint, afterActivating, afterActivatingSut: false});

    assert.deepEqual(
        reconcilePluginDeactivations(
            [event('free/free.php', 'Pro'), event('woo/woo.php', 'Pro'), event('free/free.php', 'Third')],
            [row('free/free.php', false), row('woo/woo.php', true)],
        ),
        [
            {...event('free/free.php', 'Third'), reactivated: false},
            {...event('woo/woo.php', 'Pro'), reactivated: true},
        ],
    );
});

test('reports each deactivated plugin with the activation it followed and how it ended', () => {
    const deactivations = [
        {name: 'Free', entrypoint: 'free/free.php', afterActivating: 'Pro', afterActivatingSut: true, reactivated: false},
        {name: 'Other', entrypoint: 'other/other.php', afterActivating: 'Third', afterActivatingSut: false, reactivated: true},
    ];

    assert.equal(
        formatPluginDeactivations(deactivations),
        '"Free" (free/free.php) was deactivated after activating "Pro" (the extension under test). It stayed inactive.\n' +
        '"Other" (other/other.php) was deactivated after activating "Third". It was activated again.',
    );
    assert.deepEqual(buildPluginDeactivationsAnnotation(deactivations), {
        type: PLUGIN_DEACTIVATIONS_ANNOTATION,
        description: JSON.stringify(deactivations),
    });
});
