// The block checkout saves to the session with requests that Place order does not
// wait for, and WooCommerce 11.3+ answers an order whose request overlaps one of
// them with 409 woocommerce_rest_checkout_session_changed ("Your cart changed during
// checkout"), so no order is placed (QIT-1252). Two kinds of save matter:
//
// - The address: cart/update-customer, batched through /wc/store/v1/batch. It is
//   sent 1.5s after typing stops, or straight away when an input loses focus, and
//   the cart store flags it while it runs.
// - The order note and payment method (draft saves): PUT /wc/store/v1/checkout,
//   sent as a POST with X-HTTP-Method-Override: PUT 1.5s after the last change.
//   Nothing flags them, and Place order only cancels one before it is sent, not
//   while it runs.
//
// This file is kept identical in the packaged and legacy activation suites.

const STORE_API_CHECKOUT = /\/wc\/store(\/v1)?\/checkout(\?|&|$)/;

function decodedUrl(request) {
    try {
        return decodeURIComponent(request.url());
    } catch {
        return request.url();
    }
}

function isDraftSave(request) {
    // apiFetch sends a PUT as a POST with X-HTTP-Method-Override: PUT.
    const method = request.headers()['x-http-method-override'] || request.method();

    return method.toUpperCase() === 'PUT' && STORE_API_CHECKOUT.test(decodedUrl(request));
}

// The note save is sent about 1.5s after the note is typed. If none has started by
// this long after, the checkout saves the note some other way.
const ORDER_NOTE_SAVE_START_TIMEOUT = 15000;

/**
 * Starts recording the block checkout's draft saves (PUT /checkout). Call it before
 * filling the order note, and pass the result to waitForCheckoutSaves().
 *
 * Draft saves don't queue behind each other, so a payment method save and the note
 * save can both be running, and either can finish first. Every one that started is
 * waited for. Only when no note save starts at all does it warn and carry on, so a
 * WooCommerce that saves the note differently brings back the old race instead of
 * failing every run.
 */
export function trackCheckoutDraftSaves(page) {
    const running = new Set();
    let noteSaveStarted = false;

    const onRequest = request => {
        if (!isDraftSave(request)) {
            return;
        }
        running.add(request);
        if ((request.postData() || '').includes('"order_notes"')) {
            noteSaveStarted = true;
        }
    };
    const onDone = request => running.delete(request);

    page.on('request', onRequest);
    page.on('requestfinished', onDone);
    page.on('requestfailed', onDone);

    const waitUntil = async (condition, timeout = Infinity) => {
        const deadline = Date.now() + timeout;
        while (!condition()) {
            if (Date.now() > deadline) {
                return false;
            }
            await new Promise(resolve => setTimeout(resolve, 50));
        }
        return true;
    };

    return {
        async settled() {
            try {
                if (!await waitUntil(() => noteSaveStarted, ORDER_NOTE_SAVE_START_TIMEOUT)) {
                    console.warn('QIT-1252: no order note save started, so Place order may overlap one.');
                }
                // No time limit of its own: a save that started is always waited for.
                await waitUntil(() => running.size === 0);
            } finally {
                page.off('request', onRequest);
                page.off('requestfinished', onDone);
                page.off('requestfailed', onDone);
            }
        },
    };
}

// The same checks as WooCommerce's own e2e checkout page (waitForCheckoutToFinishUpdating).
function checkoutIdle(page) {
    return page.waitForFunction(() => {
        const cart = window.wp?.data?.select('wc/store/cart');
        const checkout = window.wp?.data?.select('wc/store/checkout');

        if (
            typeof cart?.isCustomerDataUpdating !== 'function'
            || typeof cart?.isShippingRateBeingSelected !== 'function'
            || typeof checkout?.isCalculating !== 'function'
        ) {
            throw new Error('The wc/store/cart or wc/store/checkout data store is missing, so checkout saves cannot be awaited.');
        }

        return !checkout.isCalculating()
            && !cart.isShippingRateBeingSelected()
            && !cart.isCustomerDataUpdating();
    });
}

/**
 * Waits until nothing the checkout sends before Place order is still being saved.
 */
export async function waitForCheckoutSaves(page, draftSaves) {
    await checkoutIdle(page);
    // An input losing focus sends an address change still waiting out its debounce
    // straight away. One made while an earlier save was running can be waiting.
    await page.locator('#email').focus();
    await page.locator('#email').blur();
    await checkoutIdle(page);
    await draftSaves.settled();
    await checkoutIdle(page);
}
