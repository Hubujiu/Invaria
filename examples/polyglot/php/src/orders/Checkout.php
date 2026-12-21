<?php
namespace Shop;
require_once __DIR__ . '/../inventory/Inventory.php';

function Checkout(int $sku, int $qty): bool {
    return Inventory::Reserve($sku, $qty);
}
