import ael
import ael.impl as impl
import ael.ref as ref

ael.Component("store") {
    title = "Store"
    statement = "Coordinates browsing, checkout and cancellation."
    uses = [ref.component("orders"), ref.component("catalog")]
}
ael.Component("orders") {
    title = "Orders"
    statement = "Records orders after inventory reservation."
    uses = [ref.component("inventory"), ref.component("payments")]
    forbids = [ael.Forbid(ref.component("ledger")) { reason = "Stock writes must go through inventory." }]
}
ael.Component("inventory") {
    title = "Inventory"
    statement = "Owns all writes to stock, including reservation and release."
    uses = [ref.component("ledger")]
}
ael.Component("payments") {
    title = "Payments"
    statement = "Records payment intents."
}
ael.Component("catalog") {
    title = "Catalog"
    statement = "Reads availability for display, never writes stock."
    uses = [ref.component("ledger")]
}
ael.Component("ledger") {
    title = "Ledger"
    statement = "Stores sellable quantities by SKU."
}
impl.Bind(ref.component("store")) {owns = [impl.glob("src/store/**")]}
impl.Bind(ref.component("orders")) {owns = [impl.glob("src/orders/**")]}
impl.Bind(ref.component("payments")) {owns = [impl.glob("src/payments/**")]}
impl.Bind(ref.component("catalog")) {owns = [impl.glob("src/catalog/**")]}
impl.Bind(ref.component("ledger")) {owns = [impl.glob("src/ledger/**")]}
impl.Bind(ref.component("inventory")) {
    owns = [impl.glob("src/inventory/**")]
    code = [impl.symbol("reserve", file = "src/inventory/index.ts"), impl.symbol("release", file = "src/inventory/index.ts")]
}
