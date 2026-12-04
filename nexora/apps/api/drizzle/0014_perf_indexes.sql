CREATE INDEX "audit_tenant_id" ON "audit_events" USING btree ("tenant_id","id");--> statement-breakpoint
CREATE INDEX "sales_tenant_customer" ON "sales_orders" USING btree ("tenant_id","customer_id");--> statement-breakpoint
CREATE INDEX "sales_tenant_total" ON "sales_orders" USING btree ("tenant_id","total");--> statement-breakpoint
CREATE INDEX "stock_movements_tenant_created" ON "stock_movements" USING btree ("tenant_id","created_at");--> statement-breakpoint
CREATE INDEX "stock_movements_tenant_product" ON "stock_movements" USING btree ("tenant_id","product_id","created_at");