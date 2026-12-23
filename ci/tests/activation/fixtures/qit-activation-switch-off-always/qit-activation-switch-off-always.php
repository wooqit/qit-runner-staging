<?php
/**
 * Plugin Name: QIT Activation Switch Off Always Fixture
 * Description: Known-answer compatibility-set plugin that switches the companion fixture off on every admin request.
 * Version: 1.0.0
 * Requires Plugins: woocommerce
 */

add_action( 'plugins_loaded', function (): void {
	if ( ! is_admin() ) {
		return;
	}

	require_once ABSPATH . 'wp-admin/includes/plugin.php';
	if ( is_plugin_active( 'qit-activation-companion/qit-activation-companion.php' ) ) {
		deactivate_plugins( 'qit-activation-companion/qit-activation-companion.php' );
	}
} );
