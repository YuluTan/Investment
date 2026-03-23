# 部署说明

## 方式一：Railway（推荐）

1. 安装 Railway CLI 并登录：
   ```bash
   npm install -g @railway/cli
   railway login
   ```

2. 在项目目录部署：
   ```bash
   railway init   # 首次需创建项目
   railway up     # 部署
   ```

3. 添加环境变量（可选，用于 AI 简要说明）：
   - Railway 仪表盘 → Project → Variables → `AI_BUILDER_TOKEN`

---

## 方式二：Render.com

1. 将代码推送到 GitHub
2. 登录 [render.com](https://render.com) → New → Blueprint
3. 连接仓库，选择 `render.yaml`，Render 会自动识别配置
4. 在 Dashboard 中为服务添加环境变量 `AI_BUILDER_TOKEN`（可选）

---

## 方式三：Docker 自托管

```bash
docker build -t fund-holdings-tracker .
docker run -p 3000:3000 -e AI_BUILDER_TOKEN=xxx fund-holdings-tracker
```

或使用 docker-compose 配合 nginx 反向代理。
