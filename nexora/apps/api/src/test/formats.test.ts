/** Preferências de formatação por utilizador (§11): guardar, repor e validar. */
import { describe, expect, it } from "vitest";
import { addMember, signupCompany } from "./helpers.js";

describe("formatos de data e número do utilizador", () => {
  it("guarda só os campos enviados, repõe com null e não afeta outros utilizadores", async () => {
    const t = await signupCompany({ plan: "professional" });
    const other = await addMember(t.client, ["vendedor"]);
    expect((await t.client.get("/api/auth/me")).body.user.formats).toEqual({});
    expect((await t.client.get("/api/auth/me")).body.tenant.currency).toBe("AOA");

    expect((await t.client.req("PATCH", "/api/auth/me", { formats: { dateOrder: "ymd", clock: "12h" } })).status).toBe(200);
    expect((await t.client.get("/api/auth/me")).body.user.formats).toEqual({ dateOrder: "ymd", clock: "12h" });

    await t.client.req("PATCH", "/api/auth/me", { formats: { numberStyle: "comma_dot", clock: null } });
    expect((await t.client.get("/api/auth/me")).body.user.formats).toEqual({ dateOrder: "ymd", numberStyle: "comma_dot" });

    // Alterar o nome não mexe nos formatos.
    await t.client.req("PATCH", "/api/auth/me", { name: "Outro Nome" });
    expect((await t.client.get("/api/auth/me")).body.user.formats).toEqual({ dateOrder: "ymd", numberStyle: "comma_dot" });

    expect((await other.client.get("/api/auth/me")).body.user.formats).toEqual({});
  });

  it("rejeita valores e campos desconhecidos", async () => {
    const t = await signupCompany({ plan: "professional" });
    expect((await t.client.req("PATCH", "/api/auth/me", { formats: { dateOrder: "yyyy" } })).status).toBe(400);
    expect((await t.client.req("PATCH", "/api/auth/me", { formats: { currency: "USD" } })).status).toBe(400);
    expect((await t.client.get("/api/auth/me")).body.user.formats).toEqual({});
  });
});
