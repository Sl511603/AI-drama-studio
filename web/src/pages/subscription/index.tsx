import { useQuery } from "@tanstack/react-query";
import { App, Button, Skeleton, Tag } from "antd";
import { useState } from "react";
import { useTranslation } from "react-i18next";

import { usePaymentOrderFlow } from "@/components/payment/use-payment-order-flow";
import { formatCredits } from "@/constant/credits";
import { formatPaymentAmount, listPaymentProviders } from "@/services/api/payments";
import {
    cancelSubscription,
    getMySubscription,
    listSubscriptionPlans,
    startSubscriptionTrial,
} from "@/services/api/subscriptions";

const STATUS_LABEL: Record<string, string> = {
    trialing: "试用中",
    active: "生效中",
    expired: "已到期",
    canceled: "已终止",
};

export default function SubscriptionPage() {
    const { t } = useTranslation();
    const { message } = App.useApp();
    const [busy, setBusy] = useState<"trial" | "cancel" | "">("");

    const plansQuery = useQuery({ queryKey: ["subscriptions", "plans"], queryFn: listSubscriptionPlans });
    const mineQuery = useQuery({ queryKey: ["subscriptions", "me"], queryFn: getMySubscription });
    const providersQuery = useQuery({ queryKey: ["payments", "providers"], queryFn: listPaymentProviders });

    // 只取第一个可用渠道：先跑通闭环，多渠道路由等真正需要时再加。
    const provider = providersQuery.data?.providers.find((item) => item.enabled && item.configured);

    const flow = usePaymentOrderFlow({
        onGranted: async () => {
            await mineQuery.refetch();
        },
    });

    const plans = plansQuery.data?.plans ?? [];
    const mine = mineQuery.data;
    const subscription = mine?.subscription;
    const hasTrialPlan = plans.some((plan) => plan.trialDays > 0);

    const handleSubscribe = (productId: string) => {
        if (!provider) {
            message.error(t("account.subscription.noProvider"));
            return;
        }
        void flow.start(productId, provider.id);
    };

    const handleTrial = async () => {
        setBusy("trial");
        try {
            await startSubscriptionTrial();
            await mineQuery.refetch();
        } catch (error) {
            message.error(error instanceof Error ? error.message : t("common.retry"));
        } finally {
            setBusy("");
        }
    };

    const handleCancel = async () => {
        setBusy("cancel");
        try {
            await cancelSubscription();
            await mineQuery.refetch();
            message.success(t("account.subscription.cancelDone"));
        } catch (error) {
            message.error(error instanceof Error ? error.message : t("common.retry"));
        } finally {
            setBusy("");
        }
    };

    return (
        <div className="mx-auto w-full max-w-5xl px-6 py-8">
            <h1 className="text-xl font-medium">{t("account.subscription.title")}</h1>
            <p className="mt-1 text-sm text-neutral-500">{t("account.subscription.intro")}</p>

            <section className="mt-6">
                {mineQuery.isLoading ? (
                    <Skeleton active paragraph={{ rows: 2 }} />
                ) : subscription ? (
                    <div className="rounded-xl border border-neutral-200 p-5 dark:border-neutral-800">
                        <div className="flex flex-wrap items-center justify-between gap-3">
                            <div>
                                <div className="text-sm text-neutral-500">{t("account.subscription.current")}</div>
                                <div className="mt-1 text-lg font-medium">{mine?.plan?.name ?? subscription.planCode}</div>
                            </div>
                            <Tag>{STATUS_LABEL[subscription.status] ?? subscription.status}</Tag>
                        </div>
                        <div className="mt-4 flex flex-wrap gap-x-6 gap-y-2 text-sm">
                            <span>{t("account.subscription.remaining", { days: mine?.daysRemaining ?? 0 })}</span>
                            <span>
                                {t("account.subscription.expiresAt", {
                                    date: new Date(subscription.currentPeriodEnd).toLocaleDateString(),
                                })}
                            </span>
                            <span>{t("shell.credits")} {formatCredits(mine?.availableMicrocredits ?? 0)}</span>
                        </div>
                        {!subscription.canceledAt && subscription.status !== "expired" ? (
                            <Button className="mt-4" loading={busy === "cancel"} onClick={handleCancel}>
                                {t("account.subscription.cancel")}
                            </Button>
                        ) : null}
                    </div>
                ) : (
                    <div className="rounded-xl border border-dashed border-neutral-300 p-5 text-sm text-neutral-500 dark:border-neutral-700">
                        {t("account.subscription.none")}
                    </div>
                )}
            </section>

            <section className="mt-8">
                {plansQuery.isLoading ? (
                    <Skeleton active paragraph={{ rows: 3 }} />
                ) : plans.length === 0 ? (
                    <p className="text-sm text-neutral-500">{t("account.subscription.empty")}</p>
                ) : (
                    <div className="grid gap-4 sm:grid-cols-2">
                        {plans.map((plan) => (
                            <div key={plan.id} className="rounded-xl border border-neutral-200 p-5 dark:border-neutral-800">
                                <div className="flex items-baseline justify-between gap-3">
                                    <h2 className="text-base font-medium">{plan.name}</h2>
                                    <span className="text-xs text-neutral-500">
                                        {t("account.subscription.perDays", { days: plan.periodDays })}
                                    </span>
                                </div>
                                {plan.description ? (
                                    <p className="mt-2 text-sm text-neutral-500">{plan.description}</p>
                                ) : null}
                                <p className="mt-3 text-sm">
                                    {t("account.subscription.periodCredits", {
                                        credits: formatCredits(plan.creditsMicrocredits),
                                    })}
                                </p>
                                <div className="mt-4 flex flex-wrap gap-2">
                                    {plan.products.map((product) => (
                                        <Button
                                            key={product.id}
                                            type="primary"
                                            disabled={!product.canPurchase}
                                            loading={flow.creating}
                                            onClick={() => handleSubscribe(product.id)}
                                        >
                                            {product.name} · {formatPaymentAmount(product.amountFen, product.currency)}
                                        </Button>
                                    ))}
                                </div>
                                {plan.trialDays > 0 && !subscription && hasTrialPlan ? (
                                    <Button className="mt-3" loading={busy === "trial"} onClick={handleTrial}>
                                        {t("account.subscription.trial", { days: plan.trialDays })}
                                    </Button>
                                ) : null}
                            </div>
                        ))}
                    </div>
                )}
            </section>

            {flow.dialog}
        </div>
    );
}
