import ael
import ael.impl as impl
import ael.ref as ref

ael.Component("orders") {
    title = "Orders"
    statement = "Requests reservations from inventory."
    uses = [ref.component("inventory")]
    forbids = [ael.Forbid(ref.component("ledger")) { reason = "Only inventory can write stock." }]
}
ael.Component("inventory") {
    title = "Inventory"
    statement = "Owns all writes to stock."
    uses = [ref.component("ledger")]
}
ael.Component("catalog") {
    title = "Catalog"
    statement = "Reads stock, never mutates it."
    uses = [ref.component("ledger")]
}
ael.Component("ledger") {
    title = "Ledger"
    statement = "Stores sellable quantities by SKU."
}
impl.Bind(ref.component("orders")) {owns = [impl.glob("src/orders/**")]}
impl.Bind(ref.component("inventory")) {owns = [impl.glob("src/inventory/**")]}
impl.Bind(ref.component("catalog")) {owns = [impl.glob("src/catalog/**")]}
impl.Bind(ref.component("ledger")) {owns = [impl.glob("src/ledger/**")]}
