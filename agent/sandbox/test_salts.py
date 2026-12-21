"""Column format inference: `uv run --with pandas==2.3.3 --with pytest pytest sandbox`."""

import pandas as pd
import pytest

from salts import Tab, column_format, infer_format


def fmt(name, values):
    return infer_format(pd.Series(values), name)


@pytest.mark.parametrize(
    "name, values, expected",
    [
        # Years and identifiers: no thousands separator.
        ("Year", [2023, 2024], "plain"),
        ("Fiscal Yr", [2023, 2024], "plain"),
        ("Order ID", [10001, 10002], "plain"),
        ("Row ID", [1, 2], "plain"),
        ("Postal Code", [77095, 60540], "plain"),
        ("customer_id", [5, 6], "plain"),
        # Counts: integers with a separator, even when a plain word is in the name.
        ("Orders", [995, 1053], "integer"),
        ("No of Orders", [995, 1053], "integer"),
        ("Customer Count", [12, 15], "integer"),
        ("Quantity", [2, 3], "integer"),
        # Shares and rates given as fractions.
        ("Returned Orders %", [0.053, 0.061], "percent"),
        ("Sales vs Prev Year", [None, -0.04, 0.3], "percent"),
        ("Margin", [0.12, 0.2], "percent"),
        ("Discount", [0.0, 0.8], "percent"),
        ("Growth Rate", [1.5, 2.0], "percent"),
        # The same words with values already in points are plain numbers.
        ("Margin %", [12.5, 20.0], "number"),
        # Money, with no symbol unless the pipeline names the currency.
        ("Sales", [494040.21, 472993.03], "currency"),
        ("Profit", [51684.3, -5.4], "currency"),
        ("Unit Price", [3.5, 16.4], "currency"),
        ("Total Revenue", [1000, 2000], "currency"),
        # Everything else by shape.
        ("Score", [1, 2, 3], "integer"),
        ("Weight", [1.5, 2.25], "number"),
        ("Rating", [4.0, 5.0], "integer"),
        # Not numbers: left to Sheets.
        ("Region", ["West", "East"], None),
        ("Mixed", [1, "a"], None),
        ("Empty", [None, None], None),
        ("Flag", [True, False], None),
    ],
)
def test_infer_format(name, values, expected):
    assert fmt(name, values) == expected


def test_dates_by_dtype():
    assert fmt("Order Date", pd.to_datetime(["2023-01-03", "2023-01-04"])) == "date"


def test_camel_case_and_underscores_split_into_words():
    assert fmt("ReturnedOrdersPct", [0.1]) == "percent"
    assert fmt("order_year", [2023]) == "plain"


def test_tab_accepts_currency_codes_and_refuses_others():
    df = pd.DataFrame({"Sales": [1.0]})
    assert Tab(df, formats={"Sales": "currency:INR"}).formats == {"Sales": "currency:INR"}
    assert Tab(df, formats={"Sales": "plain"}).formats == {"Sales": "plain"}
    with pytest.raises(ValueError, match="currency:<ISO code>"):
        Tab(df, formats={"Sales": "currency:rupees"})
    with pytest.raises(ValueError, match="not one of"):
        Tab(df, formats={"Sales": "money"})


def test_column_format_prefers_what_was_asked_except_integer_years_and_ids():
    years = pd.Series([2023, 2024])
    assert column_format(None, years, "Year") == "plain"
    assert column_format("integer", years, "Year") == "plain"
    assert column_format("integer", years, "Orders") == "integer"
    assert column_format("text", years, "Year") == "text"
    assert column_format("currency:USD", pd.Series([1.5]), "Sales") == "currency:USD"


def test_kpi_and_chart_items():
    from salts import KPI, Chart, dashboard_items

    k = KPI("Sales this year", 745567.53, change=0.214)
    assert k.item() == {"type": "kpi", "label": "Sales this year", "value": 745567.53, "change": 0.214, "format": "currency"}
    assert KPI("Orders", 1723).item()["format"] == "integer"
    assert KPI("Returned", 0.061, format="percent").item()["format"] == "percent"
    assert KPI("Top region", "West").item()["format"] is None
    c = Chart("line", "By year", x="Year", y=["Sales", "Profit"])
    assert c.item() == {"type": "chart", "kind": "line", "tab": "By year", "x": "Year", "y": ["Sales", "Profit"], "title": "Sales, Profit by Year"}
    cols = {"By year": ["Year", "Sales", "Profit"]}
    assert dashboard_items(None, cols, 12) == []
    assert dashboard_items([k, c], cols, 12) == [k.item(), c.item()]
    with pytest.raises(ValueError, match="not an output tab"):
        dashboard_items([Chart("pie", "Missing", x="Year", y="Sales")], cols, 12)
    with pytest.raises(ValueError, match="'Margin' not in 'By year'"):
        dashboard_items([Chart("column", "By year", x="Year", y="Margin")], cols, 12)
    with pytest.raises(ValueError, match="allows 1"):
        dashboard_items([k, c], cols, 1)
    with pytest.raises(ValueError, match="only KPI"):
        dashboard_items(["x"], cols, 12)
    with pytest.raises(ValueError, match="pie chart takes one"):
        Chart("pie", "By year", x="Year", y=["Sales", "Profit"])
    with pytest.raises(ValueError, match="not one of"):
        Chart("funnel", "By year", x="Year", y="Sales")
    with pytest.raises(ValueError, match="change must be a number"):
        KPI("Sales", 1, change="up")
