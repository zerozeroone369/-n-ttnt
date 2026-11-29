# 🛍️ Tiệm Nhà Nhỏ — E-Commerce Mini Shop AI

> Nền tảng thương mại điện tử Full-stack hiện đại dành cho cửa hàng bán lẻ & quà tặng thủ công, tích hợp **Trợ Lý AI Chatbot**, **Quản Trị Phân Quyền (RBAC)**, **PWA Cài Đặt Ứng Dụng** và **Công Cụ Nhập Sản Phẩm Shopee**.

---

## 📌 Tổng Quan Dự Án

**Tiệm Nhà Nhỏ** được xây dựng theo mô hình Full-stack tách biệt rõ ràng giữa giao diện người dùng (React + Vite) và máy chủ REST API (Express + Node.js), đáp ứng đầy đủ quy trình mua sắm trực tuyến và vận hành cửa hàng:

- **Trải nghiệm mua sắm hoàn chỉnh:** Tìm kiếm sản phẩm, lọc theo danh mục & mức giá, Flash Sale đếm ngược, xem biến thể (màu sắc/kích cỡ), giỏ hàng trượt tính Freeship tự động, danh sách yêu thích (Wishlist), thanh toán COD hoặc chuyển khoản VietQR, theo dõi tiến trình đơn hàng 5 bước và tự hủy đơn khi đang chờ xử lý.
- **Trợ lý AI Chatbot thông minh:** Hỗ trợ tư vấn chọn sản phẩm, tính size theo chiều cao/cân nặng, báo giá sỉ doanh nghiệp (B2B), hướng dẫn bảo quản đồ thủ công, tra cứu đơn hàng theo mã `ORD-...` và đặt hàng trực tiếp ngay trong khung chat.
- **Hệ thống quản trị & phân quyền (RBAC):** Tách biệt quyền hạn giữa **Chủ Shop (Admin)**, **Nhân viên (Staff)** và **Khách hàng (Customer)**; mọi thao tác nhạy cảm đều được ghi vết vào **Nhật ký kiểm toán (Audit Logs)**.
- **Thu thập & đồng bộ sản phẩm:** Hỗ trợ tìm kiếm, kiểm duyệt, nhập hàng loạt và đăng bán sản phẩm từ Shopee thông qua **Chrome Extension Bridge** hoặc Scraping API, kèm cơ chế chống trùng lặp (Deduplication).

---

## 🛠️ Công Nghệ Sử Dụng

| Tầng hệ thống | Công nghệ |
| :--- | :--- |
| **Frontend** | React 18, Vite 5, Tailwind CSS 3, Lucide React, Canvas Confetti, PWA (Service Worker) |
| **Backend** | Node.js (v18+), Express 5, RESTful API, CORS, Dotenv |
| **Bảo mật & Xác thực** | Mã hóa mật khẩu PBKDF2 + SHA-256 + Salt, Token ký HMAC, Phân quyền RBAC |
| **Lưu trữ dữ liệu** | JSON Database (`server/data/ecommerce_db.json`) với Atomic Write; tùy chọn đồng bộ **Upstash Redis** hoặc **Supabase Storage** |
| **AI & Tiện ích** | Engine AI nội bộ (`aiChatEngine.js`), `@google/genai` (tùy chọn), Chrome Extension (Manifest V3) |

---

## ✨ Tính Năng Nổi Bật

### 1. 🛒 Dành Cho Khách Hàng (Storefront)
- **Giao diện tối ưu đa thiết bị:** Responsive cho cả Desktop và Mobile, hỗ trợ cài đặt dưới dạng ứng dụng PWA (**Cài App**).
- **Giỏ hàng & Thanh toán:** Tự động áp dụng mã giảm giá (Voucher), thanh toán COD hoặc quét mã **VietQR** theo đúng số tiền đơn hàng.
- **Quản lý đơn hàng cá nhân:** Xem lịch sử mua hàng, theo dõi trạng thái vận chuyển 5 bước, và **tự hủy đơn hàng** ở trạng thái *Chờ xử lý* (hệ thống tự động cộng hoàn tồn kho).

### 2. 🤖 Trợ Lý AI Chatbot
- **Tư vấn bán hàng & B2B:** Gợi ý sản phẩm phù hợp nhu cầu, báo chiết khấu sỉ theo số lượng, hỗ trợ khắc logo & xuất hóa đơn VAT.
- **Chăm sóc khách hàng:** Tra cứu nhanh trạng thái đơn hàng theo mã `ORD-...`, hướng dẫn đổi trả 1 đổi 1 và cẩm nang bảo quản.
- **Kiểm soát ngữ cảnh (Guardrail):** Chỉ tập trung hỗ trợ các vấn đề liên quan đến cửa hàng, sản phẩm và đơn hàng.

### 3. 💼 Bảng Quản Trị (Admin & Staff Dashboard)
- **Quản lý đơn hàng & Vận đơn:** Tìm kiếm đơn theo mã/tên/SĐT, cập nhật trạng thái, nhập mã vận đơn & đơn vị vận chuyển (GHTK, GHN, Viettel Post, SPX...), in phiếu giao hàng chuẩn A5.
- **Quản lý sản phẩm & Kho:** Thêm/sửa/xóa sản phẩm, quản lý bản nháp (Draft) và xuất bản hàng loạt lên trang chủ.
- **Quản lý thành viên (Admin):** Xem thống kê đơn hàng, tổng chi tiêu của từng tài khoản và chuyển đổi vai trò (`admin`, `staff`, `customer`) kèm cơ chế chống tự hạ quyền.
- **Nhập sản phẩm Shopee (Admin):** Tích hợp Chrome Extension Bridge để cào dữ liệu thật từ trình duyệt và kiểm duyệt trước khi đăng bán.
- **Nhật ký kiểm toán (Audit Logs):** Theo dõi lịch sử đăng nhập, đổi trạng thái đơn hàng, hủy đơn và phân quyền nhân sự.

---

## 📁 Cấu Trúc Thư Mục Mã Nguồn

```text
TIEM_NHA_NHO_ECOMMERCE_AI/
├── index.html                        # Tệp HTML khởi chạy ứng dụng
├── package.json                      # Cấu hình dự án, scripts & dependencies
├── vite.config.js                    # Cấu hình Vite build tool
├── tailwind.config.js                # Cấu hình Tailwind CSS
├── postcss.config.js                 # Cấu hình PostCSS
├── CHAY_UNG_DUNG.bat                 # Script khởi chạy nhanh Backend + Frontend trên Windows
├── .env.example                      # Mẫu biến môi trường (.env)
├── Dockerfile / render.yaml / vercel.json  # Cấu hình đóng gói & môi trường chạy
├── shopee_scraper.py                 # Script Python hỗ trợ cào dữ liệu (tùy chọn)
├── README.md                         # Tài liệu tổng quan dự án
│
├── chrome-extension/                 # Chrome Extension Bridge hỗ trợ lấy dữ liệu Shopee
├── public/                           # PWA manifest, Service Worker, icons & ảnh sản phẩm
│
├── server/                           # Backend REST API (Express)
│   ├── index.js                      # Khởi tạo server, routes API & phục vụ static files
│   ├── db.js                         # Quản lý JSON DB & đồng bộ Upstash Redis / Supabase
│   ├── auth.js                       # Xác thực người dùng, session token & phân quyền RBAC
│   ├── shopeeScraper.js              # Engine xử lý dữ liệu cào Shopee trên Node.js
│   ├── shopeeImporter.js             # Logic nhập & xuất bản sản phẩm hàng loạt
│   ├── extensionZip.js               # Đóng gói nhanh Chrome Extension dạng .zip
│   └── data/
│       └── ecommerce_db.json         # Cơ sở dữ liệu khởi tạo mặc định
│
└── src/                              # Mã nguồn giao diện React
    ├── App.jsx                       # Component gốc điều phối State & luồng ứng dụng
    ├── main.jsx                      # Điểm khởi chạy React 18
    ├── index.css                     # Style toàn cục & animation
    ├── components/                   # Các thành phần giao diện
    │   ├── Header.jsx                # Thanh điều hướng, tìm kiếm, giỏ hàng, tài khoản
    │   ├── Banner.jsx                # Banner chính & đồng hồ đếm ngược Flash Sale
    │   ├── ProductList.jsx           # Lưới sản phẩm, lọc danh mục, lọc giá & sắp xếp
    │   ├── ProductCard.jsx           # Thẻ sản phẩm, nút yêu thích & thêm nhanh
    │   ├── ProductModal.jsx          # Chi tiết sản phẩm, chọn biến thể & đánh giá 5 sao
    │   ├── CartDrawer.jsx            # Giỏ hàng trượt, thanh tiến trình Freeship & Voucher
    │   ├── CheckoutModal.jsx         # Đặt hàng, tạo VietQR, COD & hiệu ứng xác nhận
    │   ├── CustomerOrdersModal.jsx   # Tra cứu đơn hàng, tiến trình 5 bước & tự hủy đơn
    │   ├── WishlistDrawer.jsx        # Danh sách sản phẩm yêu thích
    │   ├── AuthModal.jsx             # Đăng nhập, đăng ký & thông tin tài khoản
    │   ├── AppDownloadModal.jsx      # Hướng dẫn cài đặt ứng dụng PWA
    │   ├── InvoicePrintModal.jsx     # In phiếu đóng gói & giao hàng (A5)
    │   ├── Chatbot.jsx               # Cửa sổ trợ lý AI Chatbot
    │   └── AdminDashboard.jsx        # Bảng quản trị: Đơn hàng, Sản phẩm, Thành viên, Voucher, Audit Logs
    ├── services/
    │   ├── api.js                    # Client gọi REST API Backend
    │   ├── storage.js                # Fallback lưu trữ LocalStorage khi offline
    │   └── aiChatEngine.js           # Bộ máy xử lý hội thoại AI & tra cứu đơn
    ├── utils/
    │   ├── productDisplay.js         # Chuẩn hóa hiển thị, lọc nháp & sắp xếp sản phẩm mới
    │   ├── shopeeFilter.js           # Lọc & phân bổ sản phẩm theo từ khóa
    │   └── shopeeCookie.js           # Chuẩn hóa & kiểm tra cookie Shopee
    └── data/
        └── initialData.js            # Dữ liệu mẫu cửa hàng, voucher & cấu hình ban đầu
```

---

## 🚀 Hướng Dẫn Cài Đặt & Chạy Cục Bộ

### 1. Yêu Cầu Môi Trường
- **Node.js:** Phiên bản `18.0` trở lên.
- **Trình duyệt:** Chrome, Edge hoặc Firefox.

### 2. Khởi Động Nhanh (Windows)
Nhấp đúp vào tệp **`CHAY_UNG_DUNG.bat`** ở thư mục gốc để tự động bật song song cả Backend (`http://localhost:5000`) và Frontend (`http://localhost:5173`).

### 3. Khởi Chạy Thủ Công Bằng Terminal

**Bước 1: Cài đặt thư viện**
```bash
npm install
```
*(Nếu gặp lỗi chặn script trên PowerShell Windows, dùng lệnh `npm.cmd install`)*

**Bước 2: Tạo file `.env` (tùy chọn)**
Sao chép `.env.example` thành `.env` nếu bạn cần cấu hình `GEMINI_API_KEY`, `UPSTASH_REDIS_REST_URL`, `SUPABASE_URL`, hoặc key scraping.

**Bước 3: Chạy Backend & Frontend trên 2 Terminal riêng**
- **Terminal 1 (Backend API Server — Port 5000):**
  ```bash
  npm run server
  ```
- **Terminal 2 (Frontend Vite — Port 5173):**
  ```bash
  npm run dev
  ```

---

## 🔐 Tài Khoản Thử Nghiệm (Demo)

| Vai trò | Email đăng nhập | Mật khẩu | Quyền hạn chính |
| :--- | :--- | :--- | :--- |
| 👑 **Chủ Shop (Admin)** | `admin@tiemnhanho.vn` | `admin123` | Toàn quyền: Doanh thu, Sản phẩm, Đơn hàng, Thành viên, Voucher, Cào Shopee, Audit Logs |
| 🛠️ **Nhân Viên (Staff)** | `staff@tiemnhanho.vn` | `staff123` | Xử lý đơn hàng, cập nhật trạng thái/vận đơn, in phiếu đóng gói A5 |
| 👤 **Khách Hàng (Customer)** | `khachhang@gmail.com` | `khach123` | Mua sắm, áp voucher, tự hủy đơn chờ xử lý, theo dõi đơn hàng & đánh giá |

*(Giao diện đăng nhập có sẵn nút **Đăng nhập nhanh 1-Click** cho từng vai trò để kiểm thử).*
