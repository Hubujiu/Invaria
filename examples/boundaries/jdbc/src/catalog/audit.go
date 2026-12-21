package catalog

import (
	"database/sql"

	_ "github.com/mattn/go-sqlite3"
)

// Quantity 供盘点报表核对单件商品的余额。
func Quantity(sku string) (int, error) {
	db, err := sql.Open("sqlite3", "warehouse.db")
	if err != nil {
		return 0, err
	}
	defer db.Close()
	const query = "SELECT quantity FROM warehouse_stock WHERE sku=?"
	var balance int
	err = db.QueryRow(query, sku).Scan(&balance)
	return balance, err
}
