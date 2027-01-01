import { test } from "node:test";
import assert from "node:assert/strict";
import { clean, findAddress, findPhone, findPrices, htmlToText, links, normalise, phoneLinks } from "./text.mjs";

test("text of a page, without what a browser would not show", () => {
  assert.equal(htmlToText(`<style>p{}</style><script>var x="<p>دلار 1</p>"</script><!-- <p>no</p> --><p>الف&nbsp;<b>ب</b>پ</p><p>a &lt; b &#1777;</p> 3 < 4`), "الف بپ a < b ۱ 3 < 4");
  assert.equal(htmlToText("a<script>never closed"), "a");
  assert.deepEqual(links(`<a href="/a?x=1&amp;y=2"></a><a class=x href='tel:+98'>`), ["/a?x=1&y=2", "tel:+98"]);
});

test("pages made to be slow are not", () => {
  const start = process.cpuUsage(); // our own work, not the wait for a busy machine
  for (const s of ["<", "<script>", "<!--", "&#", '<a href="', "دلار ", "صد و ", "120,", "<title ", "<meta ", "+98 "]) {
    const page = s.repeat(Math.floor(1_000_000 / s.length));
    findPrices(htmlToText(page)); findPrices(page); links(page); findPhone(page, "+982112345678"); findAddress(page, "تهران فردوسی ۱۲");
  }
  const ms = process.cpuUsage(start).user / 1000;
  assert.ok(ms < 20_000, `${ms} ms`); // about 5 s; minutes if one of them were quadratic
});

test("digits and letters have one spelling", () => {
  assert.equal(normalise("قيمت كالا ۱۲۳ ٤٥٦ می‌خرم"), "قیمت کالا 123 456 می خرم");
  assert.equal(clean("a\u202eb\u0000c\n d"), "a b c d");
  assert.equal(clean("x".repeat(600)).length, 500);
});

test("exchange rates are found", () => {
  for (const s of ["دلار آمریکا خرید ۱۲۰٬۵۰۰ فروش ۱۲۱٬۰۰۰", "نرخ یورو: ۱۴۰،۲۰۰", "تتر ۱۲۰۵۰۰ تومان", "درهم ۳۳ هزار تومان", "قیمت دلار صد و بیست هزار تومان",
    "سعر الدولار: دولار ١٤٨٠٠٠ دينار", "USD 120,500 EUR 140,000", "دلار ۱۲۰۵۰۰ یورو ۱۴۰۰۰۰", "120,500 تومان دلار"]) assert.ok(findPrices(s).length, s);
});

test("other numbers are not rates", () => {
  for (const s of ["", "دلار", "خرید دلار در سال ۱۴۰۵", "خرید دلار تلفن ۰۲۱۱۲۳۴۵۶۷۸", "قیمت ۵۰٬۰۰۰ تومان", "خرید ۵۰۰۰ دلار", "price: USD 1,200 for this bag",
    "نرخ دلار ۱۴۰۵/۱۰/۱۱", "Dollars and sense since 1998, buy now"]) assert.deepEqual(findPrices(s), [], s);
});

test("the same phone number in every spelling, and no other", () => {
  const page = (n) => `تماس: ${n} داخلی`;
  for (const n of ["۰۲۱-۱۲۳۴۵۶۷۸", "021 1234 5678", "+98 21 1234 5678", "0098-21-12345678", "+98 (0)21 12345678", "982112345678"]) {
    assert.ok(findPhone(page(n), "+982112345678"), n);
    if (n !== "982112345678") assert.ok(findPhone(page(n), "۰۲۱۱۲۳۴۵۶۷۸"), n);
  }
  for (const n of ["02112345679", "021123456789", "12345678", "9902112345678"]) assert.equal(findPhone(page(n), "+982112345678"), null, n);
  assert.ok(findPhone("09121234567", "9121234567"));
  assert.equal(findPhone("110", "110"), null);
  assert.deepEqual(phoneLinks(["tel:+98%2021%2012345678", "https://wa.me/989121234567", "/x"]), ["+98 21 12345678", "989121234567"]);
});

test("an address needs its telling words together", () => {
  const given = "تهران، خیابان فردوسی، پاساژ نمونه، پلاک ۱۲";
  assert.deepEqual([4, 4], (({ of, found }) => [of, found])(findAddress("نشانی: تهران - خ فردوسي - پاساژ نمونه - پلاک 12", given)));
  const far = `تهران فردوسی ${"کلمه ".repeat(50)} نمونه 12`;
  assert.equal(findAddress(far, given).found, 2);
  assert.equal(findAddress("هیچ", given).found, 0);
});
