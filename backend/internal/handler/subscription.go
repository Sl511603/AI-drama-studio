package handler

import (
	"time"

	"yingce/backend/internal/service"

	"github.com/gin-gonic/gin"
)

// RegisterSubscriptionRoutes 注册订阅相关接口。
// 价格走公开目录，权益与操作一律要求登录：订阅状态属于个人账务，不能匿名查询。
func RegisterSubscriptionRoutes(r *gin.RouterGroup, svc *service.Service) {
	r.GET("/subscriptions/plans", func(c *gin.Context) {
		plans, err := svc.SubscriptionCatalog()
		if err != nil {
			failService(c, err)
			return
		}
		ok(c, gin.H{"plans": plans})
	})
	r.GET("/subscriptions/me", func(c *gin.Context) {
		user, err := currentUser(c, svc)
		if err != nil {
			failService(c, err)
			return
		}
		view, err := svc.MySubscription(user, time.Now())
		if err != nil {
			failService(c, err)
			return
		}
		ok(c, view)
	})
	r.POST("/subscriptions/trial", func(c *gin.Context) {
		user, err := currentUser(c, svc)
		if err != nil {
			failService(c, err)
			return
		}
		subscription, err := svc.StartTrial(user)
		if err != nil {
			failService(c, err)
			return
		}
		ok(c, gin.H{"subscription": subscription})
	})
	r.POST("/subscriptions/cancel", func(c *gin.Context) {
		user, err := currentUser(c, svc)
		if err != nil {
			failService(c, err)
			return
		}
		subscription, err := svc.CancelMySubscription(user)
		if err != nil {
			failService(c, err)
			return
		}
		ok(c, gin.H{"subscription": subscription})
	})
}
