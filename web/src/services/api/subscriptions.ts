import { http } from "@/services/api/request";

export type SubscriptionStatus = "trialing" | "active" | "expired" | "canceled";

export type SubscriptionProduct = {
    id: string;
    name: string;
    /** 售价，单位是 currency 的最小单位（分 / 美分）。 */
    amountFen: number;
    currency: string;
    saleStatus?: string;
    canPurchase: boolean;
};

export type SubscriptionPlan = {
    id: string;
    code: string;
    name: string;
    description?: string;
    /** 一个周期多少天。订阅没有自动续费，到期需用户重新下单。 */
    periodDays: number;
    /** 每个周期发放的额度，单位为微积分（1 积分 = 1e6 微积分）。 */
    creditsMicrocredits: number;
    trialDays: number;
    trialCreditsMicrocredits: number;
    /** 生效期间切换到的用户分组，空表示只发额度不改变折扣与模型白名单。 */
    groupCode?: string;
    products: SubscriptionProduct[];
};

export type Subscription = {
    id: string;
    userId: string;
    planId: string;
    planCode: string;
    status: SubscriptionStatus;
    periodIndex: number;
    startedAt: string;
    currentPeriodStart: string;
    currentPeriodEnd: string;
    /** 非空表示已关闭续费，服务仍持续到 currentPeriodEnd。 */
    canceledAt?: string;
    endedAt?: string;
    sourcePaymentOrderId?: string;
    createdAt: string;
    updatedAt: string;
};

export type MySubscription = {
    /** 为空表示从未订阅或已到期。 */
    subscription?: Subscription;
    plan?: Omit<SubscriptionPlan, "products">;
    daysRemaining: number;
    /** 剩余三天内且未关闭续费，用于顶部提示。 */
    expiringSoon: boolean;
    availableMicrocredits: number;
};

export function listSubscriptionPlans() {
    return http.get<{ plans: SubscriptionPlan[] }>("/subscriptions/plans");
}

export function getMySubscription() {
    return http.get<MySubscription>("/subscriptions/me");
}

export function startSubscriptionTrial() {
    return http.post<{ subscription: Subscription }>("/subscriptions/trial");
}

export function cancelSubscription() {
    return http.post<{ subscription: Subscription }>("/subscriptions/cancel");
}
