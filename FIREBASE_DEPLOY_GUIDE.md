# دليل رفع تطبيق «لمسة نور» على Firebase Hosting (خطوة بخطوة)

يمنحك **Firebase Hosting** رابطاً مجانياً سريعاً يعمل بـ **HTTPS** (وهو شرط أساسي لفتح كاميرا الموبايل الخلفية والميكروفون وتثبيت التطبيق PWA على شاشة الهاتف).

> **أمان وخصوصية:** ملف `firebase.json` مُعدّ مسبقاً لتجاهل `.env` و`.git/` و`.firebase/` و`node_modules/` وملفات الخادم المحلي، فلا يُنشر سوى ملفات الواجهة الضرورية للتطبيق.

---

## الخطوة 1: إنشاء مشروع على Firebase
1. افتح [console.firebase.google.com](https://console.firebase.google.com/) وسجّل الدخول بحساب Google.
2. اضغط **Add project (إضافة مشروع)** واكتب الاسم مثل: `lamsat-noor` ثم اضغط **Continue** حتى يُنشأ المشروع.
3. انسخ **Project ID** الظاهر أسفل اسم المشروع.

---

## الخطوة 2: تسجيل الدخول وربط المشروع
انتقل إلى مجلد مشروع **لمسة نور** من Terminal أو PowerShell:
```powershell
cd lamsat-noor
```
ثم سجّل دخولك بحساب Google:
```powershell
npx firebase-tools login
```
واربط المجلد بمشروعك على Firebase (استبدل `PROJECT_ID` بمعرّف مشروعك):
```powershell
npx firebase-tools use PROJECT_ID
```
*(أو حدّث معرّف المشروع مباشرة داخل `.firebaserc`).*

---

## الخطوة 3: نشر التطبيق والحصول على الرابط المباشر
شغّل أمر النشر:
```powershell
npx firebase-tools deploy --only hosting
```
خلال ثوانٍ سيظهر لك رابط التطبيق المباشر:
```text
Hosting URL: https://lamsat-noor.web.app
```

---

## الخطوة 4: فتح «لمسة نور» وتثبيته على الموبايل
1. افتح الرابط `https://lamsat-noor.web.app` من متصفح **Google Chrome** على أندرويد (أو **Safari** على آيفون).
2. اختر **Add to Home screen / تثبيت التطبيق** ليظهر تطبيق **«لمسة نور»** بأيقونته على الشاشة الرئيسية.
3. افتح التطبيق واضغط **«ابدأ»** ثم **«افتح الكاميرا الآن»** للبدء فوراً في استكشاف الطعام والأشياء وألوانها بالصوت.
