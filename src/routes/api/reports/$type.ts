import { createFileRoute } from "@tanstack/react-router";
import { query } from "../../../server/ops/domain-http";
import { apiHandlers, callDb } from "../../../server/rpc";

/** GET /api/reports/:type?start=&end=&currency=&method=&asOf=&compare=&account=&record=&paymentFor=&paymentMethod=&allCurrencies=&teamMember=&project=&clients=&groupBy=&client=&period=&tax=&percentOfIncome=&changes=&revenueType=&item=&invoiceStatus=&dateField=&view=&limitTo=&timeStatus=&columns=&cursor= */
export const Route = createFileRoute("/api/reports/$type")({
  server: {
    handlers: apiHandlers({
      GET: ({ request, params }) =>
        callDb(request, "reports.run", {
          type: params.type,
          start: query(request, "start"),
          end: query(request, "end"),
          currency: query(request, "currency"),
          method: query(request, "method"),
          asOf: query(request, "asOf"),
          compare: query(request, "compare"),
          account: query(request, "account"),
          record: query(request, "record"),
          paymentFor: query(request, "paymentFor"),
          paymentMethod: query(request, "paymentMethod"),
          allCurrencies: query(request, "allCurrencies"),
          teamMember: query(request, "teamMember"),
          project: query(request, "project"),
          clients: query(request, "clients"),
          groupBy: query(request, "groupBy"),
          client: query(request, "client"),
          period: query(request, "period"),
          tax: query(request, "tax"),
          percentOfIncome: query(request, "percentOfIncome"),
          changes: query(request, "changes"),
          revenueType: query(request, "revenueType"),
          item: query(request, "item"),
          invoiceStatus: query(request, "invoiceStatus"),
          dateField: query(request, "dateField"),
          view: query(request, "view"),
          limitTo: query(request, "limitTo"),
          timeStatus: query(request, "timeStatus"),
          columns: query(request, "columns"),
          cursor: query(request, "cursor"),
        }),
    }),
  },
});
