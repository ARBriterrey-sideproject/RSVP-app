import { expect, it } from "vitest";
import en from "../../messages/en.json";
import hi from "../../messages/hi.json";
import kn from "../../messages/kn.json";
import or from "../../messages/or.json";
import { resolveTermsFrom } from "../../src/lib/terms";

function nestedKeys(value: object): string[] {
  return Object.entries(value).flatMap(([key, child]) =>
    child && typeof child === "object"
      ? [key, ...nestedKeys(child).map((path) => `${key}.${path}`)]
      : [key]
  ).sort();
}

for (const [locale, { terms, photos }] of Object.entries({ en, hi, kn, or })) {
  it(`keeps the terms and photo consent copy aligned in ${locale}`, () => {
    expect(nestedKeys(terms)).toEqual(nestedKeys(en.terms));
    expect(terms.intro).toContain(photos.onboarding.termsAgree);
    expect(JSON.stringify(photos.find)).not.toContain("Amazon");
    expect(terms.gallery.b4).toContain("Amazon Web Services");
    expect(terms.gallery.b5).toContain("{galleryDate}");
    expect(terms.gallery.b5).toContain("{faceDate}");
  });
}

it("returns to photos for an external terms origin", () => {
  expect(resolveTermsFrom("https://evil.example")).toBe("photos");
});
