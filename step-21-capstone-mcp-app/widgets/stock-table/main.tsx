// Entry point of the stock table screen (built by scripts/build-widgets.mjs).
import "../shared/zod-jitless";
import { mountWidget } from "../shared/mount";
import { StockTable } from "./StockTable";

mountWidget("Stockroom Inventory stock table", StockTable);
