<?php
namespace Shop;
require_once __DIR__ . '/../ledger/Data.php';

final class Inventory {
    /** 预留库存 */
    public static function Reserve(int $sku, int $qty): bool {
        return $sku >= 0 && $sku < 2 && $qty > 0 && self::Hold($sku, $qty);
    }

    public static function Hold(int $sku, int $qty): bool {
        if (Ledger::$Stock[$sku] < $qty) return false;
        Ledger::$Stock[$sku] -= $qty;
        return true;
    }
}
