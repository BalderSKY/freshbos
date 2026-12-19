// The signed-in person's businesses (#290): the business switcher and My Account.
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { ApiError, apiGet, apiSend } from "./api";
import { switchBusiness } from "./tab-business";

export type MyBusiness = {
  businessId: string;
  name: string;
  primary: boolean;
  status: "active" | "invited";
  roleLabel: string | null;
  current: boolean;
};

export type MyBusinesses = { data: MyBusiness[]; current: string; canCreate: boolean };

export function useMyBusinesses(enabled = true) {
  return useQuery({
    queryKey: ["my-businesses"],
    queryFn: () => apiGet<MyBusinesses>("/api/businesses"),
    enabled,
    staleTime: 60_000,
  });
}

export function useBusinessActions() {
  const qc = useQueryClient();
  const refresh = () => qc.invalidateQueries({ queryKey: ["my-businesses"] });
  return {
    open: (b: Pick<MyBusiness, "businessId">) => switchBusiness(b.businessId),
    accept: async (b: Pick<MyBusiness, "businessId">) => {
      try {
        await apiSend(`/api/businesses/${encodeURIComponent(b.businessId)}/accept`, "POST", {});
      } catch (err) {
        // Joining another business needs a confirmed sign-in email: send the link, then explain.
        if (
          err instanceof ApiError &&
          (err.body as { code?: string } | null)?.code === "verify_email"
        ) {
          const sent = await apiSend<{ sentTo?: string }>(
            "/api/auth/verify-email/send",
            "POST",
            {},
          );
          throw new Error(
            `First confirm your email address: we sent a link to ${sent.sentTo ?? "your sign-in email"}. Open it, then accept again.`,
          );
        }
        throw err;
      }
      switchBusiness(b.businessId);
    },
    decline: async (b: Pick<MyBusiness, "businessId">) => {
      await apiSend(`/api/businesses/${encodeURIComponent(b.businessId)}/decline`, "POST", {});
      await refresh();
    },
    leave: async (b: Pick<MyBusiness, "businessId">) => {
      await apiSend(`/api/businesses/${encodeURIComponent(b.businessId)}/leave`, "POST", {});
      await refresh();
    },
    create: async (input: {
      name: string;
      country: string;
      currency: string;
      timezone: string;
    }) => {
      const created = await apiSend<{ businessId: string }>("/api/businesses", "POST", input);
      switchBusiness(created.businessId);
    },
  };
}
