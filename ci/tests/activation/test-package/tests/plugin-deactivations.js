export const PLUGIN_DEACTIVATIONS_ANNOTATION = 'qit-plugin-deactivations';

/**
 * Plugins that were active before an activation and are not active after it.
 *
 * Some plugins switch another one off on purpose (a Pro version that replaces its
 * free one), so the activation loop records these and tries each one again only once.
 *
 * @param {Array<{plugin_entrypoint: string, isActive: boolean}>} before Rows read before the activation.
 * @param {Array<{plugin_entrypoint: string, isActive: boolean}>} after Rows read after it.
 * @returns {Array} The rows from `before` that are no longer active.
 */
export function findDeactivatedPlugins(before, after) {
    const activeAfter = new Set(after.filter(plugin => plugin.isActive).map(plugin => plugin.plugin_entrypoint));

    return before.filter(plugin => plugin.isActive && !activeAfter.has(plugin.plugin_entrypoint));
}

/**
 * One entry per deactivated plugin, with whether it was active when the loop ended.
 * A plugin switched off more than once keeps the last activation that did it.
 *
 * @param {Array<{name: string, entrypoint: string, afterActivating: string, afterActivatingSut: boolean}>} deactivations In the order they were seen.
 * @param {Array<{plugin_entrypoint: string, isActive: boolean}>} finalPlugins Rows read after the loop.
 * @returns {Array<{name: string, entrypoint: string, afterActivating: string, afterActivatingSut: boolean, reactivated: boolean}>}
 */
export function reconcilePluginDeactivations(deactivations, finalPlugins) {
    const activeAtEnd = new Set(finalPlugins.filter(plugin => plugin.isActive).map(plugin => plugin.plugin_entrypoint));
    const lastByEntrypoint = new Map(deactivations.map(deactivation => [deactivation.entrypoint, deactivation]));

    return Array.from(lastByEntrypoint.values())
        .map(deactivation => ({...deactivation, reactivated: activeAtEnd.has(deactivation.entrypoint)}));
}

/**
 * One line per deactivated plugin, for the log and the report attachment.
 *
 * @param {Array<{name: string, entrypoint: string, afterActivating: string, afterActivatingSut: boolean, reactivated: boolean}>} deactivations
 * @returns {string}
 */
export function formatPluginDeactivations(deactivations) {
    return deactivations
        .map(({name, entrypoint, afterActivating, afterActivatingSut, reactivated}) =>
            `"${name}" (${entrypoint}) was deactivated after activating "${afterActivating}"` +
            `${afterActivatingSut ? ' (the extension under test)' : ''}. ` +
            (reactivated ? 'It was activated again.' : 'It stayed inactive.')
        )
        .join('\n');
}

/**
 * The form kept in the CTRF result, where attachments don't survive the job.
 */
export function buildPluginDeactivationsAnnotation(deactivations) {
    return {
        type: PLUGIN_DEACTIVATIONS_ANNOTATION,
        description: JSON.stringify(deactivations),
    };
}
