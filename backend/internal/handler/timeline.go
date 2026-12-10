package handler

import (
	"net/http"

	"yingce/backend/internal/service"

	"github.com/gin-gonic/gin"
)

// RegisterTimelineRoutes 注册时间线（剪辑）相关接口。
//
// 渲染由本地 ffmpeg 完成，不经模型路由也不产生积分消耗，但仍要求登录：
// 产物写入用户资源库，归属必须可审计。请求体上限按 32MB 放，
// 时间线快照只含片段元数据与资源键，正常项目远小于该值。
func RegisterTimelineRoutes(r *gin.RouterGroup, svc *service.Service) {
	r.POST("/timeline/render", func(c *gin.Context) {
		user, err := currentUser(c, svc)
		if err != nil {
			failService(c, err)
			return
		}
		c.Request.Body = http.MaxBytesReader(c.Writer, c.Request.Body, 32<<20)
		var req service.TimelineRenderCreateRequest
		if err := c.ShouldBindJSON(&req); err != nil {
			fail(c, http.StatusBadRequest, err)
			return
		}
		task, err := svc.CreateTimelineRenderTask(user.ID, req)
		if err != nil {
			failService(c, err)
			return
		}
		ok(c, task)
	})
}
