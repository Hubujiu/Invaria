<?php
namespace Shop;
require_once __DIR__ . '/../ledger/Data.php';

function Available(int $sku): int {
    return Ledger::$Stock[$sku] ?? 0;
}
