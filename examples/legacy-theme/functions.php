<?php
// PHP 8.2 で非推奨の utf8_encode を使用 (Deprecated が出るはず)
function legacy_test_setup() {
    $s = utf8_encode('cafe');
    add_theme_support('title-tag');
}
add_action('after_setup_theme', 'legacy_test_setup');
