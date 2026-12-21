local ledger = require("ledger.data")
local M = {}

-- 预留库存
function M.Reserve(sku, qty)
    return qty > 0 and M.Hold(sku, qty)
end

function M.Hold(sku, qty)
    local available = ledger.Stock[sku] or 0
    if available < qty then return false end
    ledger.Stock[sku] = available - qty
    return true
end

return M
