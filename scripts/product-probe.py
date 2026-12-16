"""App-specific boundary probe, run only in the disposable Saleor copy."""
import json
from pathlib import Path
from unittest.mock import patch

import graphene
import pytest
from django.db import connection
from django.db.migrations.executor import MigrationExecutor

from saleor.product.models import Product


@pytest.mark.django_db
def test_product_name_boundaries(staff_api_client, product_type, permission_manage_products):
    folder = Path(__file__).resolve().parent
    request = (folder / "document.graphql").read_text("utf8")
    product_type_id = graphene.Node.to_global_id("ProductType", product_type.pk)
    with connection.cursor() as c:
        c.execute("SELECT current_database(), current_setting('server_version'), COUNT(*) FROM django_migrations")
        db, version, count = c.fetchone()
        assert db == "test_postgres"
        c.execute("""SELECT character_maximum_length, is_nullable FROM information_schema.columns
            WHERE table_schema=current_schema() AND table_name='product_product' AND column_name='name'""")
        length, nullable = c.fetchone()
    historical = MigrationExecutor(connection).loader.project_state().apps.get_model("product", "Product")
    report = {"postgres": version, "migrations": count, "tableLimit": length, "nullable": nullable,
              "migrationLimit": historical._meta.get_field("name").max_length,
              "modelLimit": Product._meta.get_field("name").max_length, "cases": []}
    scenarios = [
        ("omitted", "省略名称", {}, True),
        ("null", "null", {"name": None}, True),
        ("empty", "空字符串", {"name": ""}, True),
        ("space", "单个空格", {"name": " "}, True),
        ("auto", "单个空格，自动生成 slug", {"name": " "}, False),
        *[(str(n), f"{n} 个字", {"name": "书"*n}, True) for n in [1, 119, 120, 121, 249, 250, 251]],
    ]
    # The client permission helper runs a pre-grant denial assertion every time.
    # Grant this staff member the fixture permission just once for this matrix.
    staff_api_client.user.user_permissions.add(permission_manage_products)
    with patch("saleor.plugins.manager.PluginsManager.product_created"):
        for key, label, attrs, with_slug in scenarios:
            values = {"productType": product_type_id, **attrs}
            if with_slug:
                values["slug"] = "boundary-" + key
            before = Product.objects.count()
            response = staff_api_client.post_graphql(
                request, {"input": values})
            body = response.json()
            assert response.status_code == 200
            assert "errors" not in body, (key, "unexpected GraphQL error")
            result = body["data"]["productCreate"]
            errors = [{"field": e.get("field"), "code": e["code"]} for e in result["errors"]]
            saved = Product.objects.count() - before
            assert bool(result["product"]) == (saved == 1)
            assert saved == (0 if errors else 1)
            if saved:
                row = Product.objects.get(slug=result["product"]["slug"])
                assert row.name == result["product"]["name"]
            report["cases"].append({
                "key": key, "label": label, "slug": with_slug,
                "saved": bool(saved), "errors": errors,
                "storedLength": len(row.name) if saved else None,
            })
    (folder / "report.json").write_text(json.dumps(report, ensure_ascii=False), "utf8")
