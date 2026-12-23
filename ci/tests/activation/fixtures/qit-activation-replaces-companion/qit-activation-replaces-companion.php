<?php
/**
 * Plugin Name: QIT Activation Replaces Companion Fixture
 * Description: Known-answer extension under test that switches the companion fixture off on every admin request, as a paid plugin does to the free one it replaces.
 * Version: 1.0.0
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
