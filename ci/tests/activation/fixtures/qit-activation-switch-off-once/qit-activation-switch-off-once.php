<?php
/**
 * Plugin Name: QIT Activation Switch Off Once Fixture
 * Description: Known-answer compatibility-set plugin that switches the companion fixture off once, so it can be activated again.
 * Version: 1.0.0
 * Requires Plugins: woocommerce
 */

// Not on the activation hook: activate_plugin() writes the active list after it runs.
add_action( 'plugins_loaded', function (): void {
	if ( ! is_admin() || get_option( 'qit_activation_switch_off_once_done' ) ) {
		return;
	}

	require_once ABSPATH . 'wp-admin/includes/plugin.php';
	if ( is_plugin_active( 'qit-activation-companion/qit-activation-companion.php' ) ) {
		deactivate_plugins( 'qit-activation-companion/qit-activation-companion.php' );
		update_option( 'qit_activation_switch_off_once_done', 1 );
	}
} );
