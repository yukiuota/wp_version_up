<?php get_header(); ?>
<main>
<?php
// PHP 8.0 で削除された each() を使用 (Fatal error になるはず)
$items = array('a' => 1, 'b' => 2);
while (list($key, $val) = each($items)) {
    echo esc_html("$key=$val ");
}
?>
</main>
<?php get_footer(); ?>
