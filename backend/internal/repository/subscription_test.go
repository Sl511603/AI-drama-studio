package repository

import (
	"testing"
	"time"

	"yingce/backend/internal/model"

	"gorm.io/driver/sqlite"
	"gorm.io/gorm"
)

func openSubscriptionTestDB(t *testing.T) *gorm.DB {
	t.Helper()
	db, err := gorm.Open(sqlite.Open("file:"+t.Name()+"?mode=memory&cache=shared&_busy_timeout=5000"), &gorm.Config{})
	if err != nil {
		t.Fatal(err)
	}
	if err := db.AutoMigrate(
		&model.User{}, &model.CreditAccount{}, &model.CreditLedgerEntry{},
		&model.SubscriptionPlan{}, &model.Subscription{},
		&model.TopupProduct{}, &model.PaymentProviderConfig{}, &model.PaymentOrder{},
	); err != nil {
		t.Fatal(err)
	}
	return db
}

func seedSubscriptionPlan(t *testing.T, db *gorm.DB) model.SubscriptionPlan {
	t.Helper()
	plan := model.SubscriptionPlan{
		ID: "plan-pro", Code: "pro", Name: "专业版", GroupCode: "pro",
		PeriodDays: 30, CreditsMicrocredits: 100_000_000, Enabled: true,
	}
	if err := db.Create(&plan).Error; err != nil {
		t.Fatal(err)
	}
	return plan
}

func seedSubscriptionUser(t *testing.T, db *gorm.DB) {
	t.Helper()
	if err := db.Create(&model.User{ID: "u1", Username: "u1", UserGroup: ""}).Error; err != nil {
		t.Fatal(err)
	}
}

func TestOpenSubscriptionGrantsCreditsAndSwitchesGroup(t *testing.T) {
	db := openSubscriptionTestDB(t)
	repo := New(db)
	seedSubscriptionPlan(t, db)
	seedSubscriptionUser(t, db)

	now := time.Now()
	subscription, err := repo.OpenSubscription(OpenSubscriptionInput{
		UserID: "u1", PlanID: "plan-pro", PaymentOrderID: "order-1", Now: now,
	})
	if err != nil {
		t.Fatal(err)
	}
	if subscription.Status != model.SubscriptionActive || subscription.PeriodIndex != 1 {
		t.Fatalf("subscription = %#v", subscription)
	}
	if got := subscription.CurrentPeriodEnd.Sub(subscription.CurrentPeriodStart).Hours(); got < 24*29 || got > 24*31 {
		t.Fatalf("period length = %v hours, want about 30 days", got)
	}

	account, err := repo.CreditAccount("u1")
	if err != nil {
		t.Fatal(err)
	}
	if account.AvailableMicrocredits != 100_000_000 {
		t.Fatalf("available credits = %d, want 100000000", account.AvailableMicrocredits)
	}

	var user model.User
	if err := db.First(&user, "id = ?", "u1").Error; err != nil {
		t.Fatal(err)
	}
	if user.UserGroup != "pro" {
		t.Fatalf("user group = %q, want pro", user.UserGroup)
	}
}

func TestOpenSubscriptionIsIdempotentPerPaymentOrder(t *testing.T) {
	db := openSubscriptionTestDB(t)
	repo := New(db)
	seedSubscriptionPlan(t, db)
	seedSubscriptionUser(t, db)

	now := time.Now()
	first, err := repo.OpenSubscription(OpenSubscriptionInput{UserID: "u1", PlanID: "plan-pro", PaymentOrderID: "order-1", Now: now})
	if err != nil {
		t.Fatal(err)
	}
	// 同一订单重复回调：既不能新开一单，也不能再发一次额度。
	second, err := repo.OpenSubscription(OpenSubscriptionInput{UserID: "u1", PlanID: "plan-pro", PaymentOrderID: "order-1", Now: now})
	if err != nil {
		t.Fatal(err)
	}
	if second.ID != first.ID || second.PeriodIndex != 1 {
		t.Fatalf("duplicate open = %#v, want same subscription", second)
	}
	account, err := repo.CreditAccount("u1")
	if err != nil {
		t.Fatal(err)
	}
	if account.AvailableMicrocredits != 100_000_000 {
		t.Fatalf("available credits = %d, want 100000000 (no double grant)", account.AvailableMicrocredits)
	}
}

func TestOpenSubscriptionRenewalExtendsSameRecord(t *testing.T) {
	db := openSubscriptionTestDB(t)
	repo := New(db)
	seedSubscriptionPlan(t, db)
	seedSubscriptionUser(t, db)

	now := time.Now()
	first, err := repo.OpenSubscription(OpenSubscriptionInput{UserID: "u1", PlanID: "plan-pro", PaymentOrderID: "order-1", Now: now})
	if err != nil {
		t.Fatal(err)
	}
	renewed, err := repo.OpenSubscription(OpenSubscriptionInput{UserID: "u1", PlanID: "plan-pro", PaymentOrderID: "order-2", Now: now})
	if err != nil {
		t.Fatal(err)
	}
	if renewed.ID != first.ID {
		t.Fatalf("renewal created a new subscription %q, want %q", renewed.ID, first.ID)
	}
	if renewed.PeriodIndex != 2 {
		t.Fatalf("period index = %d, want 2", renewed.PeriodIndex)
	}
	if !renewed.CurrentPeriodStart.Equal(first.CurrentPeriodEnd) {
		t.Fatalf("renewal starts at %v, want previous end %v", renewed.CurrentPeriodStart, first.CurrentPeriodEnd)
	}
	account, err := repo.CreditAccount("u1")
	if err != nil {
		t.Fatal(err)
	}
	if account.AvailableMicrocredits != 200_000_000 {
		t.Fatalf("available credits = %d, want 200000000 (two periods)", account.AvailableMicrocredits)
	}
}

func TestExpireDueSubscriptionsRestoresGroup(t *testing.T) {
	db := openSubscriptionTestDB(t)
	repo := New(db)
	seedSubscriptionPlan(t, db)
	seedSubscriptionUser(t, db)

	now := time.Now()
	subscription, err := repo.OpenSubscription(OpenSubscriptionInput{UserID: "u1", PlanID: "plan-pro", PaymentOrderID: "order-1", Now: now})
	if err != nil {
		t.Fatal(err)
	}
	if err := db.Model(&model.Subscription{}).Where("id = ?", subscription.ID).
		Update("current_period_end", now.Add(-time.Hour)).Error; err != nil {
		t.Fatal(err)
	}

	closed, err := repo.ExpireDueSubscriptions(now)
	if err != nil {
		t.Fatal(err)
	}
	if closed != 1 {
		t.Fatalf("closed = %d, want 1", closed)
	}
	var expired model.Subscription
	if err := db.First(&expired, "id = ?", subscription.ID).Error; err != nil {
		t.Fatal(err)
	}
	if expired.Status != model.SubscriptionExpired || expired.EndedAt == nil {
		t.Fatalf("expired subscription = %#v", expired)
	}
	var user model.User
	if err := db.First(&user, "id = ?", "u1").Error; err != nil {
		t.Fatal(err)
	}
	if user.UserGroup != "" {
		t.Fatalf("user group = %q, want empty after expiry", user.UserGroup)
	}
	// 再扫一次不应重复关闭，避免 worker 多实例时刷日志与反复写库。
	if closed, err := repo.ExpireDueSubscriptions(now); err != nil || closed != 0 {
		t.Fatalf("second sweep closed=%d err=%v, want 0 nil", closed, err)
	}
}

func TestExpireKeepsManuallyAdjustedGroup(t *testing.T) {
	db := openSubscriptionTestDB(t)
	repo := New(db)
	seedSubscriptionPlan(t, db)
	seedSubscriptionUser(t, db)

	now := time.Now()
	subscription, err := repo.OpenSubscription(OpenSubscriptionInput{UserID: "u1", PlanID: "plan-pro", PaymentOrderID: "order-1", Now: now})
	if err != nil {
		t.Fatal(err)
	}
	// 管理员把用户手工调到 svip：到期不应把它改回默认组。
	if err := db.Model(&model.User{}).Where("id = ?", "u1").Update("user_group", "svip").Error; err != nil {
		t.Fatal(err)
	}
	if err := db.Model(&model.Subscription{}).Where("id = ?", subscription.ID).
		Update("current_period_end", now.Add(-time.Hour)).Error; err != nil {
		t.Fatal(err)
	}
	if _, err := repo.ExpireDueSubscriptions(now); err != nil {
		t.Fatal(err)
	}
	var user model.User
	if err := db.First(&user, "id = ?", "u1").Error; err != nil {
		t.Fatal(err)
	}
	if user.UserGroup != "svip" {
		t.Fatalf("user group = %q, want svip untouched", user.UserGroup)
	}
}

func TestCompletePaymentOrderOpensSubscriptionForPlanProduct(t *testing.T) {
	db := openSubscriptionTestDB(t)
	repo := New(db)
	plan := seedSubscriptionPlan(t, db)
	seedSubscriptionUser(t, db)

	order := model.PaymentOrder{
		ID: "payment-order-1", UserID: "u1", IdempotencyKey: "idem-1", MerchantOrderNo: "merchant-order-1",
		ProductID: "product-plan", ProductName: "专业版月付", ProductKind: model.TopupProductKindPlan, PlanID: plan.ID,
		ProviderID: "wechat-native", PluginID: "plugin-1", ProviderConfigID: "config-1", ProviderConfigVersion: 1,
		AmountFen: 9900, Currency: "CNY", ChargeAmountFen: 9900, ChargeCurrency: "CNY",
		Status: model.PaymentOrderPending, ExpiresAt: time.Now().Add(time.Hour),
	}
	if err := db.Create(&order).Error; err != nil {
		t.Fatal(err)
	}
	evidence := PaymentEvidence{ProviderTradeNo: "wechat-trade-1", ProviderStatus: "SUCCESS", AmountFen: 9900, Currency: "CNY", PaidAt: time.Now()}
	completed, granted, err := repo.CompletePaymentOrder("wechat-native", "merchant-order-1", evidence)
	if err != nil {
		t.Fatal(err)
	}
	if !granted || completed.Status != model.PaymentOrderCredited {
		t.Fatalf("completed = %#v granted=%v", completed, granted)
	}
	subscription, err := repo.OpenSubscriptionByUser("u1")
	if err != nil {
		t.Fatal(err)
	}
	if subscription.PlanID != plan.ID || subscription.SourcePaymentOrderID != order.ID {
		t.Fatalf("subscription = %#v", subscription)
	}
	account, err := repo.CreditAccount("u1")
	if err != nil {
		t.Fatal(err)
	}
	if account.AvailableMicrocredits != plan.CreditsMicrocredits {
		t.Fatalf("available credits = %d, want %d", account.AvailableMicrocredits, plan.CreditsMicrocredits)
	}
	// 回调重放：订单不再发放，订阅也不会多开一期。
	if _, granted, err := repo.CompletePaymentOrder("wechat-native", "merchant-order-1", evidence); err != nil || granted {
		t.Fatalf("replay granted=%v err=%v, want false nil", granted, err)
	}
	if again, err := repo.OpenSubscriptionByUser("u1"); err != nil || again.ID != subscription.ID {
		t.Fatalf("subscription id changed after replay: %#v err=%v", again, err)
	}
}
