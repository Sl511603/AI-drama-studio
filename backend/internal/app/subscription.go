// 订阅业务：套餐目录、我的订阅、试用开通、关闭续费、到期扫描。
//
// 设计取舍：不做自动续期。本项目支付插件只有"下单—收款"能力，没有代扣签约，
// 所以"到期自动发下一期额度"等于免费送钱。额度的周期推进只发生在两处：
// 用户再次付款（支付回调）与试用开通，其余情况一律到期降级。

package app

import (
	"errors"
	"math"
	"net/http"
	"time"

	"yingce/backend/internal/model"
	"yingce/backend/internal/repository"
)

type SubscriptionProductView struct {
	ID          string `json:"id"`
	Name        string `json:"name"`
	AmountFen   int64  `json:"amountFen"`
	Currency    string `json:"currency"`
	SaleStatus  string `json:"saleStatus,omitempty"`
	CanPurchase bool   `json:"canPurchase"`
}

type SubscriptionPlanView struct {
	ID          string `json:"id"`
	Code        string `json:"code"`
	Name        string `json:"name"`
	Description string `json:"description,omitempty"`
	PeriodDays  int    `json:"periodDays"`
	// CreditsMicrocredits 直接给前端做"每期可用多少"的展示，换算成金额由前端按自己的口径处理。
	CreditsMicrocredits      int64                     `json:"creditsMicrocredits"`
	TrialDays                int                       `json:"trialDays"`
	TrialCreditsMicrocredits int64                     `json:"trialCreditsMicrocredits"`
	GroupCode                string                    `json:"groupCode,omitempty"`
	Products                 []SubscriptionProductView `json:"products"`
}

type MySubscriptionView struct {
	Subscription          *model.Subscription    `json:"subscription"`
	Plan                  *model.SubscriptionPlan `json:"plan"`
	DaysRemaining         int                     `json:"daysRemaining"`
	ExpiringSoon          bool                    `json:"expiringSoon"`
	AvailableMicrocredits int64                   `json:"availableMicrocredits"`
}

// SubscriptionCatalog 返回可售套餐与其关联商品。只读，无需登录也能看价格。
func (s *Service) SubscriptionCatalog() ([]SubscriptionPlanView, error) {
	plans, err := s.repo.EnabledSubscriptionPlans()
	if err != nil {
		return nil, err
	}
	productsByPlan, err := s.repo.PlanProducts()
	if err != nil {
		return nil, err
	}
	views := make([]SubscriptionPlanView, 0, len(plans))
	now := time.Now()
	for _, plan := range plans {
		// 商品的可售状态与充值商品列表一致：沿用同一套装饰逻辑，
		// 避免套餐页显示"可买"却在支付时被拒。
		products := decorateTopupProducts(productsByPlan[plan.ID], now)
		productViews := make([]SubscriptionProductView, 0, len(products))
		for _, product := range products {
			productViews = append(productViews, SubscriptionProductView{
				ID: product.ID, Name: product.Name, AmountFen: product.AmountFen,
				Currency: product.Currency, SaleStatus: product.SaleStatus, CanPurchase: product.CanPurchase,
			})
		}
		// 没有挂商品或商品全部下架的套餐不展示：用户点进去也无法付款。
		if len(productViews) == 0 {
			continue
		}
		views = append(views, SubscriptionPlanView{
			ID: plan.ID, Code: plan.Code, Name: plan.Name, Description: plan.Description,
			PeriodDays: plan.PeriodDays, CreditsMicrocredits: plan.CreditsMicrocredits,
			TrialDays: plan.TrialDays, TrialCreditsMicrocredits: plan.TrialCreditsMicrocredits,
			GroupCode: plan.GroupCode, Products: productViews,
		})
	}
	return views, nil
}

// MySubscription 返回当前订阅与剩余额度。没有订阅不是错误，返回空结构由前端渲染引导。
func (s *Service) MySubscription(user *model.User, now time.Time) (*MySubscriptionView, error) {
	view := &MySubscriptionView{}
	account, err := s.repo.CreditAccount(user.ID)
	if err != nil {
		return nil, err
	}
	view.AvailableMicrocredits = account.AvailableMicrocredits
	subscription, err := s.repo.OpenSubscriptionByUser(user.ID)
	if err != nil {
		if errors.Is(err, repository.ErrSubscriptionNotFound) {
			return view, nil
		}
		return nil, err
	}
	view.Subscription = subscription
	if plan, planErr := s.repo.SubscriptionPlan(subscription.PlanID); planErr == nil {
		view.Plan = plan
	}
	// 向上取整：刚开通 7 天试用时应该显示"还剩 7 天"，而不是因为不足整日就少给一天。
	remaining := int(math.Ceil(subscription.CurrentPeriodEnd.Sub(now).Hours() / 24))
	if remaining < 0 {
		remaining = 0
	}
	view.DaysRemaining = remaining
	// 三天内提醒：给用户留出重新付款的时间，又不至于整月都在打扰。
	view.ExpiringSoon = subscription.EndedAt == nil && remaining <= 3 && subscription.CanceledAt == nil
	return view, nil
}

// CancelMySubscription 关闭续费。服务持续到本期结束，不退款、不立即停用。
func (s *Service) CancelMySubscription(user *model.User) (*model.Subscription, error) {
	return s.repo.CancelSubscription(user.ID, time.Now())
}

// StartTrial 开通试用。幂等：已有未结束订阅时直接拒绝，避免重复领取试用额度。
func (s *Service) StartTrial(user *model.User) (*model.Subscription, error) {
	plan, err := s.trialEligiblePlan()
	if err != nil {
		return nil, err
	}
	if _, err := s.repo.OpenSubscriptionByUser(user.ID); err == nil {
		return nil, NewAppError(http.StatusConflict, "已有进行中的订阅")
	} else if !errors.Is(err, repository.ErrSubscriptionNotFound) {
		return nil, err
	}
	// 历史上有过订阅的用户不再发放试用：否则每月注销重开即可白嫖。
	history, err := s.repo.SubscriptionHistory(user.ID, 1)
	if err != nil {
		return nil, err
	}
	if len(history) > 0 {
		return nil, NewAppError(http.StatusConflict, "试用仅限首次使用")
	}
	return s.repo.OpenSubscription(repository.OpenSubscriptionInput{
		UserID: user.ID, PlanID: plan.ID, Now: time.Now(),
	})
}

// trialEligiblePlan 选排序最靠前且开通了试用的套餐；没有则视为未提供试用。
func (s *Service) trialEligiblePlan() (*model.SubscriptionPlan, error) {
	plans, err := s.repo.EnabledSubscriptionPlans()
	if err != nil {
		return nil, err
	}
	for i := range plans {
		if plans[i].TrialDays > 0 {
			return &plans[i], nil
		}
	}
	return nil, NewAppError(http.StatusNotFound, "当前没有可试用的套餐")
}

// ExpireDueSubscriptions 由后台循环调用，返回本次关闭的订阅数。
func (s *Service) ExpireDueSubscriptions(now time.Time) (int, error) {
	return s.repo.ExpireDueSubscriptions(now)
}
