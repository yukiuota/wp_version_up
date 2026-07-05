<?php
/**
 * Plugin Name: Sample Plugin
 * Description: wp-checkup バッチモード動作テスト用
 * Version: 1.0
 */
add_filter('the_content', function ($content) {
    return $content . '<!-- sample-plugin active -->';
});
