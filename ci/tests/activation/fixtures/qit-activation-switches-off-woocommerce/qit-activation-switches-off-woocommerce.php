<?php
/**
 * Plugin Name: QIT Activation Switches Off WooCommerce Fixture
 * Description: Known-answer extension under test that switches off a plugin that was already active before the loop, once.
 * Version: 1.0.0
 */

// Not on the activation hook: activate_plugin() writes the active list after it runs.
add_action( 'plugins_loaded', function (): void {
	if ( ! is_admin() || get_option( 'qit_activation_switches_off_woocommerce_done' ) ) {
		return;
	}

	require_once ABSPATH . 'wp-admin/includes/plugin.php';
	if ( is_plugin_active( 'woocommerce/woocommerce.php' ) ) {
		deactivate_plugins( 'woocommerce/woocommerce.php' );
		update_option( 'qit_activation_switches_off_woocommerce_done', 1 );
	}
} );
