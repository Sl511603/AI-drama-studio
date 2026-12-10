package repository

import (
	"errors"
	"time"

	"gorm.io/gorm"
	"gorm.io/gorm/clause"

	"yingce/backend/internal/model"
)

var (
	ErrSubscriptionPlanNotFound = errors.New("订阅套餐不存在或已下架")
	ErrSubscriptionNotFound     = errors.New("没有进行中的订阅")
	ErrSubscriptionPlanInvalid  = errors.New("订阅套餐配置不完整")
)

// OpenSubscriptionInput 是开通或续期订阅的入参。
// PaymentOrderID 为空表示试用或管理端赠送，非空时用于幂等：同一订单只开一次卡。
type OpenSubscriptionInput struct {
	UserID         string
	PlanID         string
	PaymentOrderID string
	Now            time.Time
}

// OpenSubscription 在独立事务内开通或续期订阅。
func (r *Repository) OpenSubscription(input OpenSubscriptionInput) (*model.Subscription, error) {
	var result *model.Subscription
	err := r.Transaction(func(repo *Repository) error {
		subscription, err := repo.openSubscriptionTx(repo.db, input)
		if err != nil {
			return err
		}
		result = subscription
		return nil
	})
	if err != nil {
		return nil, err
	}
	return result, nil
}

// openSubscriptionTx 是可被外层事务复用的开卡实现。
//
// 支付回调必须在自己已有的事务里开卡：订单状态改 credited 与订阅落库要原子，
// 否则一次崩溃会留下"钱收了、卡没开"或"卡开了、订单还挂在待支付"的错位。
func (r *Repository) openSubscriptionTx(tx *gorm.DB, input OpenSubscriptionInput) (*model.Subscription, error) {
	now := input.Now
	if now.IsZero() {
		now = time.Now()
	}
	var plan model.SubscriptionPlan
	if err := tx.First(&plan, "id = ?", input.PlanID).Error; err != nil {
		if errors.Is(err, gorm.ErrRecordNotFound) {
			return nil, ErrSubscriptionPlanNotFound
		}
		return nil, err
	}
	if plan.PeriodDays <= 0 {
		return nil, ErrSubscriptionPlanInvalid
	}

	// 幂等：同一支付订单重复回调时直接返回已开的订阅，不再叠加周期。
	if input.PaymentOrderID != "" {
		var existing model.Subscription
		err := tx.First(&existing, "source_payment_order_id = ?", input.PaymentOrderID).Error
		if err == nil {
			return &existing, nil
		}
		if !errors.Is(err, gorm.ErrRecordNotFound) {
			return nil, err
		}
	}

	var result model.Subscription
	var current model.Subscription
	err := tx.Clauses(clause.Locking{Strength: "UPDATE"}).
		First(&current, "user_id = ? AND ended_at IS NULL", input.UserID).Error
	switch {
	case err == nil && current.PlanID == plan.ID:
		// 续费：周期顺延而不是新开，历史额度与账本保持连贯。
		// 已过期但 worker 还没扫到时，从 now 重新起算，避免把过去的空档算进新周期。
		periodStart := current.CurrentPeriodEnd
		if now.After(periodStart) {
			periodStart = now
		}
		updates := map[string]any{
			"period_index":         current.PeriodIndex + 1,
			"current_period_start": periodStart,
			"current_period_end":   periodStart.AddDate(0, 0, plan.PeriodDays),
			"status":               model.SubscriptionActive,
			"canceled_at":          nil,
			"plan_code":            plan.Code,
			"updated_at":           now,
		}
		if input.PaymentOrderID != "" {
			updates["source_payment_order_id"] = input.PaymentOrderID
		}
		if err := tx.Model(&model.Subscription{}).Where("id = ?", current.ID).Updates(updates).Error; err != nil {
			return nil, err
		}
		if err := tx.First(&result, "id = ?", current.ID).Error; err != nil {
			return nil, err
		}
	case err == nil:
		// 换套餐：旧订阅立即结束，分组由新套餐重新决定，避免两套权益并存。
		if err := tx.Model(&model.Subscription{}).Where("id = ?", current.ID).Updates(map[string]any{
			"status":     model.SubscriptionExpired,
			"ended_at":   now,
			"updated_at": now,
		}).Error; err != nil {
			return nil, err
		}
		next, err := r.createSubscriptionTx(tx, plan, input, now)
		if err != nil {
			return nil, err
		}
		result = next
	case errors.Is(err, gorm.ErrRecordNotFound):
		next, err := r.createSubscriptionTx(tx, plan, input, now)
		if err != nil {
			return nil, err
		}
		result = next
	default:
		return nil, err
	}

	if err := r.applyPlanGroupTx(tx, input.UserID, plan.GroupCode, now); err != nil {
		return nil, err
	}
	if err := r.grantPeriodCreditsTx(tx, result, plan, now); err != nil {
		return nil, err
	}
	return &result, nil
}

// createSubscriptionTx 建一条新订阅。周期从 now 起算，与续费分支互不重叠。
func (r *Repository) createSubscriptionTx(tx *gorm.DB, plan model.SubscriptionPlan, input OpenSubscriptionInput, now time.Time) (model.Subscription, error) {
	status := model.SubscriptionActive
	periodDays := plan.PeriodDays
	if plan.TrialDays > 0 && input.PaymentOrderID == "" {
		// 无支付订单且套餐支持试用，视为试用开通；额度由 grantPeriodCreditsTx 单独发放。
		status = model.SubscriptionTrialing
		periodDays = plan.TrialDays
	}
	subscription := model.Subscription{
		ID:                   newRepositoryID(),
		UserID:               input.UserID,
		PlanID:               plan.ID,
		PlanCode:             plan.Code,
		Status:               status,
		PeriodIndex:          1,
		StartedAt:            now,
		CurrentPeriodStart:   now,
		CurrentPeriodEnd:     now.AddDate(0, 0, periodDays),
		SourcePaymentOrderID: input.PaymentOrderID,
	}
	if err := tx.Create(&subscription).Error; err != nil {
		return subscription, err
	}
	return subscription, nil
}

// applyPlanGroupTx 把用户切到套餐分组。GroupCode 为空时不动用户分组，
// 这样"只发额度不分层"的套餐不会把管理员手工设置的 VIP 组踢掉。
func (r *Repository) applyPlanGroupTx(tx *gorm.DB, userID string, groupCode string, now time.Time) error {
	if groupCode == "" {
		return nil
	}
	return tx.Model(&model.User{}).Where("id = ?", userID).
		Updates(map[string]any{"user_group": groupCode, "updated_at": now}).Error
}

// grantPeriodCreditsTx 发放本周期额度。幂等键由订阅 ID 与周期序号拼成，
// 多实例同时扫到同一期时，只有先插入账本的那次真正入账。
func (r *Repository) grantPeriodCreditsTx(tx *gorm.DB, subscription model.Subscription, plan model.SubscriptionPlan, now time.Time) error {
	amount := plan.CreditsMicrocredits
	entryType := model.CreditLedgerSubscription
	referenceKey := model.PeriodGrantReferenceKey(subscription.ID, subscription.PeriodIndex)
	note := "订阅额度 · " + plan.Name
	if subscription.Status == model.SubscriptionTrialing {
		amount = plan.TrialCreditsMicrocredits
		entryType = model.CreditLedgerSubscriptionTrial
		referenceKey = model.TrialGrantReferenceKey(subscription.ID)
		note = "试用额度 · " + plan.Name
	}
	if amount <= 0 {
		return nil
	}
	account := model.CreditAccount{UserID: subscription.UserID}
	if err := tx.Clauses(clause.OnConflict{DoNothing: true}).Create(&account).Error; err != nil {
		return err
	}
	entry := model.CreditLedgerEntry{
		ID:                 newRepositoryID(),
		UserID:             subscription.UserID,
		Type:               entryType,
		AmountMicrocredits: amount,
		ReferenceKey:       &referenceKey,
		Note:               note,
	}
	created := tx.Clauses(clause.OnConflict{Columns: []clause.Column{{Name: "reference_key"}}, DoNothing: true}).Create(&entry)
	if created.Error != nil {
		return created.Error
	}
	if created.RowsAffected == 0 {
		return nil
	}
	if err := tx.Model(&model.CreditAccount{}).Where("user_id = ?", subscription.UserID).Updates(map[string]any{
		"available_microcredits": gorm.Expr("available_microcredits + ?", amount),
		"version":                gorm.Expr("version + 1"),
		"updated_at":             now,
	}).Error; err != nil {
		return err
	}
	if err := tx.First(&account, "user_id = ?", subscription.UserID).Error; err != nil {
		return err
	}
	return tx.Model(&entry).Updates(map[string]any{
		"available_delta_microcredits": amount,
		"available_after_microcredits": account.AvailableMicrocredits,
		"reserved_after_microcredits":  account.ReservedMicrocredits,
	}).Error
}

// OpenSubscriptionByUser 返回用户当前占槽位的订阅；没有则返回 ErrSubscriptionNotFound。
func (r *Repository) OpenSubscriptionByUser(userID string) (*model.Subscription, error) {
	var subscription model.Subscription
	err := r.db.First(&subscription, "user_id = ? AND ended_at IS NULL", userID).Error
	if errors.Is(err, gorm.ErrRecordNotFound) {
		return nil, ErrSubscriptionNotFound
	}
	if err != nil {
		return nil, err
	}
	return &subscription, nil
}

// SubscriptionHistory 返回用户的历史订阅，最新在前。
func (r *Repository) SubscriptionHistory(userID string, limit int) ([]model.Subscription, error) {
	if limit <= 0 || limit > 100 {
		limit = 20
	}
	var items []model.Subscription
	err := r.db.Where("user_id = ?", userID).Order("created_at desc").Limit(limit).Find(&items).Error
	return items, err
}

// EnabledSubscriptionPlans 返回可售套餐，按运营排序。
func (r *Repository) EnabledSubscriptionPlans() ([]model.SubscriptionPlan, error) {
	var plans []model.SubscriptionPlan
	err := r.db.Where("enabled = ?", true).Order("sort_order asc, created_at asc").Find(&plans).Error
	return plans, err
}

// AllSubscriptionPlans 供管理端使用，包含已下架套餐。
func (r *Repository) AllSubscriptionPlans() ([]model.SubscriptionPlan, error) {
	var plans []model.SubscriptionPlan
	err := r.db.Order("sort_order asc, created_at asc").Find(&plans).Error
	return plans, err
}

// SubscriptionPlan 按 ID 读取套餐。
func (r *Repository) SubscriptionPlan(id string) (*model.SubscriptionPlan, error) {
	var plan model.SubscriptionPlan
	err := r.db.First(&plan, "id = ?", id).Error
	if errors.Is(err, gorm.ErrRecordNotFound) {
		return nil, ErrSubscriptionPlanNotFound
	}
	if err != nil {
		return nil, err
	}
	return &plan, nil
}

// PlanProducts 返回 kind=plan 的上架商品，按套餐 ID 归组，供套餐页展示售价。
// 一个套餐可以挂多个商品（月付/年付），因此返回值是切片而不是单值。
func (r *Repository) PlanProducts() (map[string][]model.TopupProduct, error) {
	var products []model.TopupProduct
	err := r.db.Where("kind = ? AND enabled = ?", model.TopupProductKindPlan, true).
		Order("amount_fen asc").Find(&products).Error
	if err != nil {
		return nil, err
	}
	grouped := make(map[string][]model.TopupProduct, len(products))
	for _, product := range products {
		if product.PlanID == "" {
			continue
		}
		grouped[product.PlanID] = append(grouped[product.PlanID], product)
	}
	return grouped, nil
}

// CancelSubscription 关闭续费但不立即停服务：服务持续到本期结束，ended_at 保持不变。
func (r *Repository) CancelSubscription(userID string, now time.Time) (*model.Subscription, error) {
	var result model.Subscription
	err := r.Transaction(func(repo *Repository) error {
		var current model.Subscription
		if err := repo.db.First(&current, "user_id = ? AND ended_at IS NULL", userID).Error; err != nil {
			if errors.Is(err, gorm.ErrRecordNotFound) {
				return ErrSubscriptionNotFound
			}
			return err
		}
		if current.CanceledAt != nil {
			result = current
			return nil
		}
		if err := repo.db.Model(&model.Subscription{}).Where("id = ?", current.ID).Updates(map[string]any{
			"canceled_at": now,
			"updated_at":  now,
		}).Error; err != nil {
			return err
		}
		return repo.db.First(&result, "id = ?", current.ID).Error
	})
	if err != nil {
		return nil, err
	}
	return &result, nil
}

// ExpireDueSubscriptions 关闭已过服务期的订阅并把用户分组还原。
//
// 逐条独立事务而不是一次批量：降级要连带改 users 表，批量事务在用户量大时
// 会长时间持锁，影响扣费这类高频写入。单条失败不影响其余订阅到期处理。
func (r *Repository) ExpireDueSubscriptions(now time.Time) (int, error) {
	var due []model.Subscription
	if err := r.db.Where("ended_at IS NULL AND current_period_end <= ?", now).Find(&due).Error; err != nil {
		return 0, err
	}
	expired := 0
	for _, subscription := range due {
		err := r.Transaction(func(repo *Repository) error {
			updated := repo.db.Model(&model.Subscription{}).
				Where("id = ? AND ended_at IS NULL", subscription.ID).
				Updates(map[string]any{"status": model.SubscriptionExpired, "ended_at": now, "updated_at": now})
			if updated.Error != nil {
				return updated.Error
			}
			if updated.RowsAffected == 0 {
				return nil
			}
			expired++
			if err := repo.restoreUserGroup(repo.db, subscription, now); err != nil {
				return err
			}
			return nil
		})
		if err != nil {
			return expired, err
		}
	}
	return expired, nil
}

// restoreUserGroup 只在用户当前分组仍是该套餐分组时还原，避免覆盖管理员手动调整。
func (r *Repository) restoreUserGroup(tx *gorm.DB, subscription model.Subscription, now time.Time) error {
	var plan model.SubscriptionPlan
	if err := tx.First(&plan, "id = ?", subscription.PlanID).Error; err != nil {
		if errors.Is(err, gorm.ErrRecordNotFound) {
			return nil
		}
		return err
	}
	if plan.GroupCode == "" {
		return nil
	}
	return tx.Model(&model.User{}).
		Where("id = ? AND user_group = ?", subscription.UserID, plan.GroupCode).
		Update("user_group", "").Error
}

// ExpiringSubscriptions 返回即将到期且未关闭续费的订阅，供后台提醒任务使用。
func (r *Repository) ExpiringSubscriptions(from, to time.Time) ([]model.Subscription, error) {
	var items []model.Subscription
	err := r.db.Where("ended_at IS NULL AND canceled_at IS NULL AND current_period_end > ? AND current_period_end <= ?", from, to).
		Order("current_period_end asc").Find(&items).Error
	return items, err
}
