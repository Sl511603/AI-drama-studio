// 订阅后台 worker：把已过服务期的订阅关掉，并把用户分组还原。
//
// 只做"到期降级"一件事：本项目没有代扣签约，自动续期会变成免费发放额度。
// 周期推进只在支付回调（用户再次付款）与试用开通时发生，见 repository.openSubscriptionTx。

package app

import (
	"context"
	"log"
	"time"
)

func (s *Service) startSubscriptionWorker(ctx context.Context) {
	s.runWorkerLoop(func(ctx context.Context) {
		sweep := func() {
			expired, err := s.ExpireDueSubscriptions(time.Now())
			if err != nil {
				log.Printf("subscription expire sweep failed: %v", err)
				return
			}
			if expired > 0 {
				log.Printf("subscription expire sweep closed %d subscription(s)", expired)
			}
		}
		sweep()
		// 一分钟一次足够：到期判定以 current_period_end 为准，晚几十秒不影响正确性，
		// 只是用户多看一会儿"已到期"的状态。频率过高只会与扣费写入抢锁。
		ticker := time.NewTicker(time.Minute)
		defer ticker.Stop()
		for {
			select {
			case <-ctx.Done():
				return
			case <-ticker.C:
				sweep()
			}
		}
	})
}
