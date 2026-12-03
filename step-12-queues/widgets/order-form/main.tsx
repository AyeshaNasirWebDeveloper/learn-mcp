// Entry point of the OrderForm widget bundle (built by scripts/build-widgets.mjs).
import "../shared/zod-jitless";
import { mountWidget } from "../shared/mount";
import { OrderForm } from "./OrderForm";

mountWidget("Stockroom OrderForm", OrderForm);
