local inventory = require("inventory.api")
local M = {}

function M.Checkout(sku, qty)
    return inventory.Reserve(sku, qty)
end

return M
