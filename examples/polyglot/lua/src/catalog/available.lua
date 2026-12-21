local ledger = require("ledger.data")
local M = {}

function M.Available(sku)
    return ledger.Stock[sku] or 0
end

return M
