import { Button, Skeleton } from "antd";
import { Check, CircleAlert, Coins } from "lucide-react";
import type { ReactNode } from "react";
import { useTranslation } from "react-i18next";

import { PaymentBrandIcon } from "@/components/payment-brand-icons";
import { formatCredits } from "@/constant/credits";
import { currentLocale, translate } from "@/i18n";
import { estimatePaymentCharge, type PaymentOption } from "@/lib/payment-options";
import { cn } from "@/lib/utils";
import { formatPaymentAmount, type TopupProduct } from "@/services/api/payments";

import "./workspace-wallet-topup.css";

/** 只保留积分套餐；存储扩容已下线，不再展示存储空间商品。 */
export type TopupCategory = "all" | "credits";

const SALE_TIME_FORMAT: Intl.DateTimeFormatOptions = { hour12: false, month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit" };

function productAvailability(product: TopupProduct) {
    if (product.saleStatus === "upcoming") return translate("account.wallet.topup.startsAt", { time: product.saleStartAt ? new Date(product.saleStartAt).toLocaleString(currentLocale(), SALE_TIME_FORMAT) : translate("account.wallet.topup.tbd") });
    if (product.saleStatus === "ended") return translate("account.wallet.topup.ended");
    if (product.saleStatus === "sold_out") return translate("account.wallet.topup.soldOut");
    if (product.saleStrategy === "inventory") return translate("account.wallet.topup.stockRemaining", { count: product.stockRemaining ?? 0 });
    if (product.saleStrategy === "periodic") return translate("account.wallet.topup.periodicLimit", { days: product.periodDays, limit: product.periodPurchaseLimit });
    if (product.saleStrategy === "timed" && product.saleEndAt) return translate("account.wallet.topup.endsAt", { time: new Date(product.saleEndAt).toLocaleString(currentLocale(), SALE_TIME_FORMAT) });
    return "";
}

/** 选中商品的权益摘要，结算栏与卡片共用。 */
export function topupProductValue(product: TopupProduct) {
    return translate("account.wallet.topup.creditsValue", { amount: formatCredits(product.creditsMicrocredits, 6) });
}

function ProductCard({ product, selected, onSelect }: { product: TopupProduct; selected: boolean; onSelect: () => void }) {
    const availability = productAvailability(product);
    return (
        <button
            type="button"
            className={cn("wallet-topup-card is-credits", selected && "is-selected")}
            aria-pressed={selected}
            disabled={!product.canPurchase}
            title={product.description ? `${product.name}：${product.description}` : product.name}
            onClick={onSelect}
        >
            <span className="wallet-topup-card-head">
                <span className="wallet-topup-kind-icon is-small" aria-hidden="true">
                    <Coins />
                </span>
                <span className="wallet-topup-card-name">{product.name}</span>
                {selected ? <Check className="wallet-topup-card-check" aria-hidden="true" /> : null}
            </span>
            <span className="wallet-topup-card-value">{topupProductValue(product)}</span>
            <span className="wallet-topup-card-foot">
                <span className="wallet-topup-card-meta">{availability ? <span className={cn("wallet-topup-chip", !product.canPurchase && "is-muted")}>{availability}</span> : null}</span>
                <span className="wallet-topup-card-price">
                    <small>{product.currency === "USD" ? "$" : "¥"}</small>
                    {(product.amountFen / 100).toFixed(2)}
                </span>
            </span>
        </button>
    );
}

function TopupGroup({ products, selectedProductId, onSelectProduct }: { products: TopupProduct[]; selectedProductId: string; onSelectProduct: (id: string) => void }) {
    const { t } = useTranslation();
    const description = t("account.wallet.topup.kinds.credits.description");
    return (
        <section className="wallet-topup-group" data-topup-kind="credits" aria-labelledby="wallet-topup-group-credits">
            <header className="wallet-topup-group-head">
                <span className="wallet-topup-kind-icon is-small" aria-hidden="true">
                    <Coins />
                </span>
                <div>
                    <h3 id="wallet-topup-group-credits">{t("account.wallet.topup.kinds.credits.group")}</h3>
                    <p title={description}>{description}</p>
                </div>
            </header>
            {products.length ? (
                <div className="wallet-topup-grid">
                    {products.map((product) => (
                        <ProductCard key={product.id} product={product} selected={selectedProductId === product.id} onSelect={() => onSelectProduct(product.id)} />
                    ))}
                </div>
            ) : (
                <div className="wallet-topup-group-empty">{t("account.wallet.topup.kinds.credits.empty")}</div>
            )}
        </section>
    );
}

export function WalletTopupPanel({
    loading,
    products,
    paymentOptions,
    usdCnyRate,
    selectedProduct,
    onSelectProduct,
    selectedOptionKey,
    onSelectOption,
    creating,
    onPay,
}: {
    loading: boolean;
    products: TopupProduct[];
    /** 渠道展开后的支付入口，易支付等聚合渠道的每种支付方式各一个。 */
    paymentOptions: PaymentOption[];
    /** 1 USD 兑换的 CNY，用于预估跨币种渠道的实付金额。 */
    usdCnyRate?: string;
    selectedProduct?: TopupProduct;
    onSelectProduct: (id: string) => void;
    selectedOptionKey: string;
    onSelectOption: (key: string) => void;
    creating: boolean;
    onPay: () => void;
}) {
    const { t } = useTranslation();

    if (loading) {
        return (
            <div className="workspace-wallet-content wallet-topup">
                <Skeleton active paragraph={{ rows: 6 }} />
            </div>
        );
    }

    const selectedOption = paymentOptions.find((option) => option.key === selectedOptionKey);
    const chargeFor = (option: PaymentOption) => (selectedProduct ? estimatePaymentCharge(selectedProduct.amountFen, selectedProduct.currency, option.settlementCurrency, usdCnyRate) : null);
    const selectedCharge = selectedOption ? chargeFor(selectedOption) : null;
    const showConvertedCharge = Boolean(selectedProduct && selectedCharge && selectedCharge.currency !== selectedProduct.currency);
    const selectedOptionPayable = Boolean(selectedOption && (!selectedProduct || selectedCharge));

    return (
        <div className="workspace-wallet-content wallet-topup">
            <div className="wallet-topup-groups">
                <TopupGroup products={products} selectedProductId={selectedProduct?.id || ""} onSelectProduct={onSelectProduct} />
            </div>

            {products.length ? (
                <footer className="wallet-topup-checkout">
                    <div className="wallet-topup-checkout-summary">
                        {selectedProduct ? (
                            <>
                                <span className="wallet-topup-kind-icon" aria-hidden="true">
                                    <Coins />
                                </span>
                                <span>
                                    <strong>{selectedProduct.name}</strong>
                                    <small>{topupProductValue(selectedProduct)}</small>
                                </span>
                                <b className="wallet-topup-checkout-price">
                                    {formatPaymentAmount(selectedProduct.amountFen, selectedProduct.currency)}
                                    {showConvertedCharge && selectedCharge ? (
                                        <small title={t("account.wallet.topup.convertedTitle", { rate: usdCnyRate })}>{t("account.wallet.topup.convertedAmount", { amount: formatPaymentAmount(selectedCharge.amountFen, selectedCharge.currency) })}</small>
                                    ) : null}
                                </b>
                            </>
                        ) : (
                            <span className="wallet-topup-checkout-hint">{t("account.wallet.topup.selectPlan")}</span>
                        )}
                    </div>
                    {paymentOptions.length ? (
                        <div className="workspace-wallet-providers" role="radiogroup" aria-label={t("account.wallet.topup.paymentMethod")}>
                            {paymentOptions.map((option) => {
                                // 渠道结算货币与商品不同且未配置汇率时无法换算，入口禁用并说明原因。
                                const unavailable = Boolean(selectedProduct && !chargeFor(option));
                                return (
                                    <button
                                        key={option.key}
                                        type="button"
                                        role="radio"
                                        aria-checked={selectedOptionKey === option.key}
                                        className={selectedOptionKey === option.key ? "is-selected" : ""}
                                        disabled={unavailable}
                                        title={unavailable ? t("account.wallet.topup.currencyUnsupported", { settlement: option.settlementCurrency, currency: selectedProduct?.currency }) : option.name}
                                        onClick={() => onSelectOption(option.key)}
                                    >
                                        <PaymentBrandIcon providerId={option.providerId} icon={option.icon} compact />
                                        {option.name}
                                    </button>
                                );
                            })}
                        </div>
                    ) : (
                        <span className="wallet-topup-checkout-hint">{t("account.wallet.topup.noProvider")}</span>
                    )}
                    <Button type="primary" size="large" loading={creating} disabled={!selectedProduct || !selectedProduct.canPurchase || !selectedOptionPayable} onClick={onPay}>
                        {t("account.wallet.topup.payNow")}
                    </Button>
                </footer>
            ) : (
                <div className="workspace-wallet-inline-state">
                    <CircleAlert />
                    <div>
                        <strong>{t("account.wallet.topup.unavailableTitle")}</strong>
                        <span>{t("account.wallet.topup.unavailableDescription")}</span>
                    </div>
                </div>
            )}
        </div>
    );
}
