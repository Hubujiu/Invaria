import '../inventory/api.dart' as inventory;

bool Checkout(int sku, int qty) {
  return inventory.Reserve(sku, qty);
}
