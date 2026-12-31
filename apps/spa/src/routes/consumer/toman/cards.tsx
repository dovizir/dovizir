/** /my-cards: bank cards kept on this phone only (encrypted), for selling hawala for toman. */
"use client";

import { useState } from "react";
import { useTranslations } from "next-intl";
import { Link } from "react-router-dom";
import { useAccount } from "wagmi";
import { Card, Field, Msg, btn2Cls, btnCls, inputCls } from "@/components/v1d-ui";
import { toAsciiDigits } from "@/lib/ascii-digits";
import { bankOfCard, cardTitle, groupCard, luhnOk, shebaOk, useBankName, useSavedCards, type SavedCard } from "@/lib/toman/cards";

export default function MyCardsPage() {
  const t = useTranslations("toman.cards");
  const bankName = useBankName();
  const { address } = useAccount();
  const { cards, save } = useSavedCards(address);
  const [adding, setAdding] = useState(false);
  const [card, setCard] = useState("");
  const [sheba, setSheba] = useState("");
  const [holder, setHolder] = useState("");
  const [nickname, setNickname] = useState("");
  const [error, setError] = useState("");

  const cardDigits = toAsciiDigits(card).replace(/[\s-]/g, "");
  const shebaText = toAsciiDigits(sheba).replace(/[\s-]/g, "").toUpperCase();
  const shebaFull = shebaText && !shebaText.startsWith("IR") ? `IR${shebaText}` : shebaText;
  const cardBad = cardDigits !== "" && !luhnOk(cardDigits);
  const shebaBad = shebaFull !== "" && !shebaOk(shebaFull);
  const bank = luhnOk(cardDigits) ? bankOfCard(cardDigits) : null;
  const ready = holder.trim() !== "" && (cardDigits || shebaFull) && !cardBad && !shebaBad;

  async function add() {
    setError("");
    const next: SavedCard = {
      id: crypto.randomUUID(),
      ...(cardDigits ? { card: cardDigits } : {}),
      ...(shebaFull ? { sheba: shebaFull } : {}),
      holder: holder.trim(),
      nickname: nickname.trim(),
    };
    try {
      await save([...(cards ?? []), next]);
      setCard("");
      setSheba("");
      setHolder("");
      setNickname("");
      setAdding(false);
    } catch {
      setError(t("saveFailed"));
    }
  }

  return (
    <div className="flex flex-col gap-lg">
      <h1 className="text-xl font-medium text-foreground">{t("title")}</h1>
      <Msg>{t("onPhone")}</Msg>
      <Card>
        {cards === null ? (
          <p className="text-sm text-muted">…</p>
        ) : cards.length === 0 ? (
          <p className="text-sm text-muted">{t("none")}</p>
        ) : (
          <ul className="divide-y divide-border">
            {cards.map((c) => (
              <li key={c.id} className="flex flex-wrap items-center justify-between gap-sm py-md" data-testid="card-row">
                <span className="min-w-0">
                  <span className="block text-sm font-medium text-foreground" dir="auto">
                    {cardTitle(c)}
                  </span>
                  {c.card ? (
                    <span className="block text-xs text-muted">
                      {bankName(bankOfCard(c.card)) ? `${bankName(bankOfCard(c.card))} · ` : ""}<bdi dir="ltr" className="font-mono">{groupCard(c.card)}</bdi>
                    </span>
                  ) : null}
                  {c.sheba ? (
                    <span className="block text-xs text-muted">
                      {t("sheba")}: <bdi dir="ltr" className="font-mono">{c.sheba}</bdi>
                    </span>
                  ) : null}
                  <span className="block text-xs text-muted">
                    {t("holder")}: <bdi dir="auto">{c.holder}</bdi>
                  </span>
                </span>
                <button type="button" className={btn2Cls} onClick={() => void save(cards.filter((x) => x.id !== c.id))}>
                  {t("remove")}
                </button>
              </li>
            ))}
          </ul>
        )}
      </Card>

      {adding ? (
        <Card title={t("addTitle")}>
          <div className="flex flex-col gap-md">
            <Field label={t("number")}>
              <input inputMode="numeric" dir="ltr" data-testid="card-number" className={inputCls} value={card} maxLength={19} onChange={(e) => setCard(e.target.value)} placeholder="6037 99•• •••• ••••" />
            </Field>
            {cardBad ? <p className="text-xs text-danger">{t("badNumber")}</p> : null}
            {bank ? <p className="text-xs text-muted">{t("bank", { bank: bankName(bank) })}</p> : null}
            <Field label={t("holder")}>
              <input data-testid="card-holder" className={inputCls} value={holder} maxLength={100} onChange={(e) => setHolder(e.target.value)} />
            </Field>
            <p className="text-xs text-muted">{t("holderWhy")}</p>
            <Field label={t("shebaOptional")}>
              <input dir="ltr" data-testid="card-sheba" className={inputCls} value={sheba} maxLength={34} onChange={(e) => setSheba(e.target.value)} placeholder="IR…" />
            </Field>
            {shebaBad ? <p className="text-xs text-danger">{t("badSheba")}</p> : null}
            <p className="text-xs text-muted">{t("shebaWhy")}</p>
            <Field label={t("nickname")}>
              <input data-testid="card-nickname" className={inputCls} value={nickname} maxLength={40} onChange={(e) => setNickname(e.target.value)} />
            </Field>
            <button type="button" className={btnCls} data-testid="card-save" disabled={!ready} onClick={add}>
              {t("save")}
            </button>
            {error ? <Msg tone="danger">{error}</Msg> : null}
          </div>
        </Card>
      ) : (
        <button type="button" className={btnCls} data-testid="card-add" onClick={() => setAdding(true)}>
          {t("add")}
        </button>
      )}
      <Link to="/sell-toman" className={`${btn2Cls} text-center`}>
        {t("back")}
      </Link>
    </div>
  );
}
