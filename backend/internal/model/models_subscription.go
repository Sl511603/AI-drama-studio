package model

import (
	"strconv"
	"time"
)

// SubscriptionStatus 是订阅实例的生命周期状态。
//
// 取舍：不设 past_due。本项目不做代扣，续费由用户手动支付完成，
// 因此不存在"扣款失败"这个中间态；到期即 expired，避免多一个无处置逻辑的空档状态。
type SubscriptionStatus string

const (
	// SubscriptionTrialing 试用中。到期后不自动转付费，必须用户主动下单。
	SubscriptionTrialing SubscriptionStatus = "trialing"
	// SubscriptionActive 生效中。CanceledAt 非空表示已关闭续费，但服务持续到本期结束。
	SubscriptionActive SubscriptionStatus = "active"
	// SubscriptionExpired 已到期。EndedAt 非空，用户分组已切回 default。
	SubscriptionExpired SubscriptionStatus = "expired"
	// SubscriptionCanceled 立即终止（退款或管理端强制）。EndedAt 非空。
	SubscriptionCanceled SubscriptionStatus = "canceled"
)

// SubscriptionPlan 是订阅套餐定义。用户只能提交套餐 ID 下单，
// 不能自报金额、周期或额度，这三项完全由服务端持有。
//
// 取舍：套餐不存售价。售价一律由关联的 TopupProduct 决定，
// 这样下单、币种换算、回调验签和对账全部复用既有支付链路，
// 套餐只负责回答"生效后发多少额度、切到哪个分组"。
type SubscriptionPlan struct {
	ID          string `json:"id" gorm:"primaryKey;size:36"`
	Code        string `json:"code" gorm:"size:40;uniqueIndex"`
	Name        string `json:"name" gorm:"size:120"`
	Description string `json:"description,omitempty" gorm:"size:500"`
	// GroupCode 是订阅生效期间用户切换到的 UserGroup 编码。
	// 空串表示不改变分组：只发额度，折扣倍率和模型白名单维持原样。
	GroupCode  string `json:"groupCode,omitempty" gorm:"size:40;not null;default:''"`
	PeriodDays int    `json:"periodDays" gorm:"not null;default:30"`
	// CreditsMicrocredits 是每个周期开始时发放到个人积分账户的额度。
	// 额度不清零：上一周期剩余额度与本期叠加，避免用户因"用不完就作废"而犹豫下单。
	CreditsMicrocredits int64 `json:"creditsMicrocredits" gorm:"not null;default:0"`
	// TrialDays 为 0 表示该套餐不提供试用。试用额度单独配置，
	// 不读 CreditsMicrocredits，避免试用期直接给满一个周期的量。
	TrialDays                int  `json:"trialDays" gorm:"not null;default:0"`
	TrialCreditsMicrocredits int64 `json:"trialCreditsMicrocredits" gorm:"not null;default:0"`
	Enabled                  bool `json:"enabled" gorm:"index"`
	SortOrder                int  `json:"sortOrder" gorm:"index"`
	CreatedAt                time.Time `json:"createdAt"`
	UpdatedAt                time.Time `json:"updatedAt"`
}

// Subscription 是用户持有的订阅实例。一个用户同一时刻最多一条 ended_at 为空的记录，
// 由部分唯一索引 idx_subscription_open_user 保证；PG 与 SQLite 都支持带 WHERE 的唯一索引。
type Subscription struct {
	ID     string `json:"id" gorm:"primaryKey;size:36"`
	UserID string `json:"userId" gorm:"size:36;index;uniqueIndex:idx_subscription_open_user,where:ended_at IS NULL"`
	PlanID string `json:"planId" gorm:"size:36;index"`
	// PlanCode 是开通时的套餐编码快照。套餐改名或下架不影响历史订阅的展示与核算。
	PlanCode string             `json:"planCode" gorm:"size:40;not null;default:''"`
	Status   SubscriptionStatus `json:"status" gorm:"size:24;index"`
	// PeriodIndex 是当前周期序号，从 1 开始；周期发放的幂等键由它拼出。
	PeriodIndex        int       `json:"periodIndex" gorm:"not null;default:1"`
	StartedAt          time.Time `json:"startedAt" gorm:"index"`
	CurrentPeriodStart time.Time `json:"currentPeriodStart"`
	CurrentPeriodEnd   time.Time `json:"currentPeriodEnd" gorm:"index"`
	// CanceledAt 非空表示用户已关闭续费，服务仍持续到 CurrentPeriodEnd。
	CanceledAt *time.Time `json:"canceledAt,omitempty"`
	// EndedAt 非空表示订阅已失效；为 NULL 即占用该用户的"进行中"槽位。
	EndedAt *time.Time `json:"endedAt,omitempty" gorm:"index"`
	// SourcePaymentOrderID 记录开卡来源订单，便于对账时从订单反查订阅。
	// 试用订阅为空。
	SourcePaymentOrderID string `json:"sourcePaymentOrderId,omitempty" gorm:"size:36;index"`
	// AutoRenewEnabled / ProviderAgreementID 为将来接微信委托代扣、支付宝周期扣款预留。
	// 当前不写入、不读取；预留字段可以避免拿到资质后再改表。
	AutoRenewEnabled    bool      `json:"autoRenewEnabled" gorm:"not null;default:false"`
	ProviderAgreementID string    `json:"-" gorm:"size:120;not null;default:''"`
	CreatedAt           time.Time `json:"createdAt"`
	UpdatedAt           time.Time `json:"updatedAt"`
}

// IsOpen 判断订阅是否仍占用用户槽位。CanceledAt 非空不算关闭：服务要到本期结束。
func (s *Subscription) IsOpen() bool {
	return s.EndedAt == nil
}

// CoversNow 判断订阅当前是否处于服务期。
func (s *Subscription) CoversNow(now time.Time) bool {
	return s.EndedAt == nil && !now.Before(s.StartedAt) && now.Before(s.CurrentPeriodEnd)
}

// PeriodGrantReferenceKey 生成周期发放的幂等键，交给 GrantCreditsOnce 抢占。
// 同一订阅同一期无论被 worker 扫到几次、几个实例同时扫，都只会入账一次。
func PeriodGrantReferenceKey(subscriptionID string, periodIndex int) string {
	return "sub:" + subscriptionID + ":p" + strconv.Itoa(periodIndex)
}

// TrialGrantReferenceKey 生成试用额度幂等键，与付费周期互不干扰。
func TrialGrantReferenceKey(subscriptionID string) string {
	return "sub:" + subscriptionID + ":trial"
}
