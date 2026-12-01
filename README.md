<div dir="rtl">

# splus — کتابخانه‌ی Node.js برای ساخت بات سروش پلاس (Splus)

`splus` یک کلاینت سبک، سریع و بدون وابستگی خارجی برای **Bot API سروش پلاس** به زبان JavaScript (Node.js) است. همه‌ی کارهای سطح پایین (ارسال درخواست، ریتری، پولینگ، وبهوک، آپلود و دانلود فایل، مدیریت خطا و ...) را خودش انجام می‌دهد تا شما فقط روی منطق بات تمرکز کنید.

## فهرست مطالب

1. [ویژگی‌ها](#ویژگیها)
2. [نصب و شروع سریع](#نصب-و-شروع-سریع)
3. [مفاهیم اصلی](#مفاهیم-اصلی)
4. [تنظیمات (Options)](#تنظیمات-options)
5. [مدل‌ها (Models)](#مدلها-models)
6. [فیلترها و مسیریابی](#فیلترها-و-مسیریابی)
7. [میدلورها (Middleware)](#میدلورها-middleware)
8. [متدهای کلیدی](#متدهای-کلیدی)
9. [متدهای کمکی](#متدهای-کمکی)
10. [مدیریت خطا](#مدیریت-خطا)
11. [نکات مهم و بهینه‌سازی](#نکات-مهم-و-بهینهسازی)
12. [پشتیبانی](#پشتیبانی)

---

## ویژگی‌ها

- بدون هیچ وابستگی خارجی (فقط ماژول‌های داخلی Node.js)
- دو روش دریافت آپدیت: **Long Polling** و **Webhook**
- پردازش هم‌زمان آپدیت‌ها، با حفظ **ترتیب پیام‌های هر چت**
- ریتری خودکار با backoff نمایی برای خطاهای شبکه، خطاهای ۵xx و خطای ۴۲۹ (Rate Limit)
- مسیریاب (Router) مدرن با `Ctx` و میدلور، در کنار هندلرهای ساده
- متدهای کمکی فراوان: ارسال پیام طولانی، کیبوردسازها، پرسش و پاسخ چندمرحله‌ای، ارسال گروهی و ...
- محدودکننده‌ی نرخ ارسال (Rate Limiter) اختیاری
- خاموش‌شدن تمیز (Graceful Shutdown)
- حذف خودکار توکن از پیام‌های خطا و لاگ‌ها
- شناسه‌های بسیار بزرگ بدون خرابی خوانده و ارسال می‌شوند

---

## نصب و شروع سریع

**نیازمندی:** Node.js نسخه‌ی **۱۸ یا بالاتر**.

فایل `splus.js` را در پروژه‌ی خود کپی کنید (یا اگر فایل `package.json` این کتابخانه در ریشه‌ی مخزن است، با `npm install github:alishirgol/splus` نصب کنید). پروژه‌ی شما باید ماژول ES باشد؛ یعنی در `package.json` پروژه‌تان این خط را داشته باشید:

```json
{ "type": "module" }
```

### یک بات ساده

```js
import { Bot, optKeyboard, inlineGrid, btn, logging } from './splus.js';

const bot = new Bot(process.env.BOT_TOKEN, { logger: console });

bot.use(logging());

bot.cmd('start', async (c) => {
  await c.reply(
    'سلام ' + c.sender.first_name,
    optKeyboard(inlineGrid(2, btn('گزینه ۱', 'n:1'), btn('گزینه ۲', 'n:2'))),
  );
});

bot.action('n:', async (c) => {
  await c.answer('ثبت شد');
  await c.edit('انتخاب شما: ' + c.data);
});

await bot.start();
```

متد `start()` تا زمان دریافت `Ctrl+C` یا سیگنال `SIGTERM` اجرا می‌شود و سپس بات را به‌صورت تمیز خاموش می‌کند.

---

## مفاهیم اصلی

### کلاس `Bot`
همه‌چیز حول کلاس `Bot` می‌چرخد. با `new Bot(token, options)` (یا `createBot(token, options)`) ساخته می‌شود و هم وظیفه‌ی ارتباط با API و هم ثبت هندلرها را بر عهده دارد.

### جریان پردازش آپدیت

```
دریافت آپدیت (Polling یا Webhook)
        │
        ▼
بررسی waitForMessage / ask   ← اگر کسی منتظر پاسخ بود، پیام همین‌جا تحویل داده می‌شود
        │
        ▼
صف پردازش (بر اساس چت)
        │
        ▼
onUpdate → هندلرهای ساده (onCommand / onMessage / onCallback)
        │
        ▼
مسیریاب جدید (cmd / text / hears / media / action / edited) + میدلورها
        │
        ▼
پاسخ خودکار به Callback (در صورت فعال بودن autoAnswer)
```

### دو سبک هندلر

| سبک | توضیح | مثال |
|---|---|---|
| **ساده** | هندلر مستقیم پیام یا کلیک خام را می‌گیرد | `bot.onCommand('start', (msg) => ...)` |
| **جدید (Ctx)** | هندلر شیء `Ctx` می‌گیرد و میدلور و متدهای کمکی دارد | `bot.cmd('start', async (c) => ...)` |

هر دو سبک هم‌زمان قابل استفاده‌اند و برای هر آپدیت هر دو اجرا می‌شوند.

### ترتیب پردازش و هم‌زمانی

- آپدیت‌ها بر اساس **شناسه‌ی چت** بین صف‌ها تقسیم می‌شوند؛ پس پیام‌های یک چت همیشه **به ترتیب** پردازش می‌شوند، ولی چت‌های مختلف **هم‌زمان** اجرا می‌شوند.
- یک هندلر کند، دریافت آپدیت‌های بعدی چت‌های دیگر را متوقف نمی‌کند.
- اگر هندلری خطا بدهد یا استثنا پرتاب کند، کل برنامه از کار نمی‌افتد؛ خطا به `onError` داده یا لاگ می‌شود.

### نکته درباره‌ی نام‌ها
مدل‌های دریافتی (پیام، کاربر، چت و ...) **همان JSON سرور** هستند؛ پس نام فیلدها `snake_case` است (مثل `message_id` و `first_name`). اما گزینه‌هایی که شما به کتابخانه می‌دهید `camelCase` هستند (مثل `parseMode` و `replyMarkup`).

---

## تنظیمات (Options)

```js
const bot = new Bot('BOT_TOKEN', {
  timeout: 30000,
  retries: 3,
  autoAnswer: true,
  workers: 8,
  queueSize: 64,
  minChatInterval: 1000,
  globalRate: 25,
  shutdownTimeout: 10000,
  logger: console,
  debug: false,
});
```

| گزینه | نوع | پیش‌فرض | توضیح |
|---|---|---|---|
| `baseUrl` | `string` | `https://api.splus.ir` | آدرس پایه‌ی API (برای سرور اختصاصی یا پروکسی) |
| `timeout` | `number` (میلی‌ثانیه) | `30000` | تایم‌اوت هر درخواست. زمان Long Poll خودکار به آن اضافه می‌شود. برای آپلود فایل نیز بر اساس حجم زمان اضافه می‌شود |
| `retries` | `number` | `2` | تعداد دفعات تلاش مجدد |
| `autoAnswer` | `boolean` | `true` | اگر هندلرها به Callback پاسخ نداده باشند، خودکار پاسخ خالی داده می‌شود تا دکمه در حالت «در حال بارگذاری» نماند |
| `logger` | `function` یا شیء دارای `log` | `null` | مثلاً `console` یا `(msg) => ...`. اگر نباشد لاگی چاپ نمی‌شود |
| `workers` | `number` | `8` | تعداد صف‌های هم‌زمان پردازش آپدیت |
| `queueSize` | `number` | `64` | ظرفیت هر صف؛ در صورت پر شدن، دریافت آپدیت جدید منتظر می‌ماند |
| `minChatInterval` | `number` (میلی‌ثانیه) | `0` (غیرفعال) | حداقل فاصله‌ی بین ارسال‌ها به یک چت |
| `globalRate` | `number` | `0` (غیرفعال) | حداکثر تعداد ارسال/ویرایش در ثانیه برای کل بات |
| `shutdownTimeout` | `number` (میلی‌ثانیه) | `10000` | مهلت انتظار برای تمام‌شدن پردازش‌های در حال اجرا هنگام خاموشی |
| `debug` | `boolean` | `false` | لاگ جزئیات هر درخواست (متد، کد وضعیت و زمان) |

---

## مدل‌ها (Models)

مدل‌ها شیءهای ساده‌ی JavaScript هستند و دقیقاً همان فیلدهای JSON سرور را دارند.

### آپدیت (`update`)

| فیلد | توضیح |
|---|---|
| `update_id` | شناسه‌ی یکتای آپدیت |
| `message` | پیام جدید |
| `edited_message` | پیام ویرایش‌شده |
| `callback_query` | کلیک روی دکمه‌ی شیشه‌ای |

### پیام (`message`)

| فیلد | توضیح |
|---|---|
| `message_id` | شناسه‌ی پیام |
| `date` | زمان ارسال (Unix) |
| `text` | متن پیام |
| `caption` | کپشن پیام‌های رسانه‌ای |
| `chat` | چت مبدأ |
| `from` | فرستنده |
| `reply_to_message` | پیامی که به آن ریپلای شده |
| `entities` / `caption_entities` | موجودیت‌های متن (لینک، منشن و ...) |
| `media_group_id` | شناسه‌ی آلبوم |
| `photo` | آرایه‌ی تصاویر در اندازه‌های مختلف |
| `document`، `audio`، `video`، `voice`، `animation`، `video_note`، `sticker` | رسانه‌های پیوست‌شده |
| `contact` | مخاطب ارسال‌شده |
| `location` | موقعیت مکانی |

### چت (`chat`)
`id`، `type` (`private`، `group`، `supergroup` و ...)، `title`، `username`، `first_name`

### کاربر (`user`)
`id`، `is_bot`، `first_name`، `last_name`، `username`، `language_code`

### کلیک دکمه (`callback_query`)
`id` (برای پاسخ‌دادن)، `from` (کلیک‌کننده)، `message` (پیامی که دکمه روی آن است)، `data` (داده‌ی دکمه)

### فایل (`file`)
هر فایل رسانه‌ای: `file_id`، `file_unique_id`، `file_name`، `mime_type`، `file_size`، `width`، `height`، `duration`، `title`، `performer`

### شناسه‌های بزرگ
شناسه‌هایی که بیش از ۱۵ رقم باشند (مثل `id` و `chat_id`) به‌صورت **رشته** خوانده می‌شوند تا دقتشان از بین نرود و هنگام ارسال دوباره به‌صورت عدد فرستاده می‌شوند. برای تبدیل مطمئن هر شناسه به رشته از `idString(x)` استفاده کنید.

### ساخت فایل برای ارسال
با این سازنده‌ها مشخص کنید فایل از کجا می‌آید:

| سازنده | کاربرد |
|---|---|
| `fromPath(path)` | آپلود فایل از دیسک (اگر وجود نداشته باشد خطا می‌دهد) |
| `fromUrl(url)` | سرور خودش فایل را از لینک دانلود می‌کند |
| `fromId(fileId)` | ارسال مجدد فایلی که قبلاً روی سرور هست |
| `fromBytes(name, buffer)` | آپلود از حافظه |
| `fromStream(name, stream)` | آپلود از یک Stream (ابتدا در حافظه جمع می‌شود) |

### گزینه‌های ارسال پیام (`MessageOptions`)

| فیلد | توضیح |
|---|---|
| `parseMode` | `HTML` یا `MarkdownV2` |
| `entities` | موجودیت‌های دستی متن |
| `replyMarkup` | کیبورد (شیشه‌ای، معمولی یا حذف کیبورد) |
| `disableWebPagePreview` | غیرفعال‌کردن پیش‌نمایش لینک |
| `replyToMessageId` | ریپلای به پیام |
| `allowSendingWithoutReply` | ارسال حتی اگر پیام مقصد حذف شده باشد |

می‌توانید چند شیء گزینه را پشت‌سر هم بدهید؛ مقادیر ترکیب می‌شوند:

```js
await bot.sendText(chatId, 'سلام', optHTML(), optKeyboard(kb), optNoPreview());
```

---

## فیلترها و مسیریابی

### هندلرهای ساده

| متد | چه زمانی اجرا می‌شود |
|---|---|
| `onMessage(h)` | فقط پیام‌های جدید |
| `onEditedMessage(h)` | فقط پیام‌های ویرایش‌شده |
| `onAnyMessage(h)` | هر دو |
| `onMessageFiltered({ new, edited }, h)` | فیلتر دلخواه |
| `onCommand('name', h)` | فقط دستور `/name` |
| `onCallback(h)` | همه‌ی کلیک‌های دکمه |
| `onUpdate(h)` | هر آپدیتی (بدون فیلتر) |

> اگر پیامی با یک `onCommand` ثبت‌شده مطابقت داشته باشد، هندلرهای `onMessage` برای آن پیام اجرا **نمی‌شوند**. دستورهایی که هندلر ندارند به `onMessage` می‌رسند.

### فیلترهای مسیریاب جدید

| متد | چه زمانی اجرا می‌شود |
|---|---|
| `cmd('start', h)` | پیام با دستور `/start` (بدون حساسیت به حروف بزرگ و کوچک) |
| `text(h)` | هر پیامی که متن دارد |
| `hears(regexOrString, h)` | متن یا کپشن پیام با عبارت باقاعده مطابقت داشته باشد |
| `media(h)` | پیام دارای عکس، فایل، ویدیو، صدا، استیکر و ... |
| `action('prefix', h)` | کلیک دکمه‌ای که `callback_data` آن با `prefix` شروع می‌شود |
| `edited(h)` | پیام ویرایش‌شده |

**قوانین تطبیق:**

1. برای Callbackها، اولین `action` ثبت‌شده که پیشوندش مطابقت دارد اجرا می‌شود.
2. برای پیام‌های دستوری ابتدا `cmd` مطابق بررسی می‌شود.
3. در غیر این صورت `hears`، `text` و `media` به ترتیب ثبت بررسی می‌شوند و **اولین** مطابق اجرا می‌شود.
4. دستوری که `cmd` ندارد، به `text` و `hears` می‌رسد.
5. دستورهای خطاب‌شده به بات دیگر (`/cmd@otherbot`) نادیده گرفته می‌شوند.

> مسیرهای **خاص‌تر** را اول و مسیرهای کلی‌تر (مثل `text`) را آخر ثبت کنید.

---

## میدلورها (Middleware)

میدلور تابعی است که هندلر را می‌گیرد و هندلر جدیدی برمی‌گرداند (برای لاگ، احراز هویت، محدودیت و ...):

```js
const requireText = () => (next) => async (c) => {
  if (!c.text) return;
  return next(c);
};

bot.use(requireText());
```

ثبت با `bot.use(...)`؛ اولین میدلور ثبت‌شده **بیرونی‌ترین** لایه است.

| میدلور | کاربرد |
|---|---|
| `logging()` | لاگ شناسه‌ی آپدیت، کاربر، مدت اجرا و خطا |
| `allowUsers('id1', 'id2')` | فقط کاربران مجاز (مثلاً ادمین‌ها) اجازه‌ی ادامه دارند |
| `onlyPrivate()` | فقط چت‌های خصوصی |

برای مدیریت خطاهای هندلرها:

```js
bot.onError((c, err) => {
  console.error(`خطا از کاربر ${idString(c.userId)}:`, err);
});
```

---

## متدهای کلیدی

تقریباً همه‌ی متدها `Promise` برمی‌گردانند و **نتیجه‌ی پاسخ سرور** (مثلاً خود پیام ارسال‌شده) را مستقیم می‌دهند.

### ساخت و اجرا

#### `new Bot(token, options)` و `createBot(token, options)`
ساخت بات. تنظیمات در بخش [تنظیمات](#تنظیمات-options) توضیح داده شده.

#### `bot.start(allowed)`
ساده‌ترین روش اجرا. Long Polling را با تایم‌اوت ۳۰ ثانیه شروع می‌کند، به `Ctrl+C` و `SIGTERM` گوش می‌دهد و هنگام خاموشی منتظر تمام‌شدن پردازش‌ها می‌ماند. `allowed` فهرست انواع آپدیت مجاز است (اختیاری).

#### `bot.run({ pollTimeout, dropPending, allowed })`
اجرای Long Polling با کنترل کامل:

| گزینه | توضیح |
|---|---|
| `pollTimeout` | مدت انتظار هر درخواست Long Poll به ثانیه (پیش‌فرض ۳۰) |
| `dropPending` | آیا آپدیت‌های انباشته‌شده‌ی قبلی نادیده گرفته شوند |
| `allowed` | فهرست انواع آپدیت مجاز |

نکات: اگر وبهوک فعال باشد خودکار حذف می‌شود؛ خطای `401` (توکن نامعتبر) باعث توقف و پرتاب خطا می‌شود؛ خطاهای دیگر با backoff نمایی دوباره تلاش می‌شوند. با فراخوانی `bot.stop()`، این متد پس از تمام‌شدن پردازش‌های جاری بدون خطا تمام می‌شود.

#### `bot.stop()`
متوقف‌کردن `run` یا `runWebhook` از هر جای برنامه. وضعیت اجرا از `bot.running` قابل خواندن است.

#### `bot.runWebhook(options)`
اجرای سرور وبهوک. آپدیت‌ها بلافاصله با `200` تأیید و سپس پردازش می‌شوند (پس هندلر کند باعث تایم‌اوت سرور نمی‌شود). آدرس `/healthz` برای پایش سلامت فعال است.

```js
await bot.runWebhook({
  publicUrl: 'https://example.com',
  port: 8443,
  setHook: true,
  secretToken: 'یک-رشته-تصادفی',
  certFile: 'cert.pem',
  keyFile: 'key.pem',
});
```

| گزینه | توضیح |
|---|---|
| `publicUrl` | آدرس عمومی سرور شما |
| `port` | پورت (پیش‌فرض ۸۰۸۰) |
| `host` | آدرس شنود (پیش‌فرض `0.0.0.0`) |
| `path` | مسیر وبهوک (پیش‌فرض: توکن با `_` به‌جای `:`) |
| `setHook` | آیا هنگام شروع، `setWebhook` فراخوانی شود |
| `extra` | پارامترهای اضافه برای `setWebhook` |
| `secretToken` | توکن مخفی برای تأیید هدر درخواست‌ها (در صورت پشتیبانی سرور) |
| `certFile` / `keyFile` | در صورت پر بودن هر دو، سرور با HTTPS اجرا می‌شود |

> پورت‌های رایج وبهوک در ثابت `WEBHOOK_PORTS` قرار دارند: `443`، `80`، `88`، `8443`.

#### `bot.processUpdate(update)`
پردازش یک آپدیت به‌صورت دستی؛ مناسب وقتی سرور HTTP خودتان را دارید و آپدیت را دستی تحویل می‌دهید.

---

### فراخوانی مستقیم API

#### `bot.call(method, params, options)`
فراخوانی هر متد API با پارامترهای دلخواه (به‌صورت `snake_case` مثل خود API) و دریافت `result`. مقادیر `undefined` و `null` خودکار حذف می‌شوند. ریتری و Rate Limit خودکار اعمال می‌شود.

```js
const info = await bot.call('getWebhookInfo');
```

---

### ارسال پیام

#### `sendMessage(chatId, text, ...opts)` و `sendText(...)`
ارسال پیام متنی؛ پیام ارسال‌شده را برمی‌گرداند (برای ویرایش یا حذف‌های بعدی). این دو متد یکی هستند.

#### `reply(msg, text, ...opts)` و `replyText(...)`
ارسال پاسخ (ریپلای) به یک پیام.

#### `sendHTML` و `sendMarkdown`
ارسال با `parseMode` برابر `HTML` یا `MarkdownV2`. برای متن ورودی کاربر حتماً از `escapeHTML` یا `escapeMarkdownV2` استفاده کنید.

#### `sendKeyboard(chatId, text, markup, ...opts)`
ارسال پیام همراه با کیبورد.

#### `sendLong(chatId, text, ...opts)`
ارسال متن‌های بلندتر از ۴۰۹۶ نویسه با تقسیم هوشمند (ترجیحاً در خط جدید یا فاصله). آرایه‌ای از پیام‌های ارسال‌شده برمی‌گرداند. کیبورد به آخرین تکه و ریپلای به اولین تکه می‌چسبد.

> هنگام استفاده در حالت HTML یا Markdown دقت کنید تگ‌ها در نقطه‌ی برش باز نمانند.

#### `forwardMessage(chatId, fromChatId, messageId)` و `copyMessage(chatId, fromChatId, messageId, caption)`
فوروارد یا کپی یک پیام از چتی به چت دیگر.

---

### ارسال رسانه

| متد | توضیح |
|---|---|
| `sendPhoto(chatId, file, caption, extra)` | تصویر |
| `sendAudio(...)` | فایل صوتی |
| `sendDocument(...)` | سند / فایل عمومی |
| `sendVideo(...)` | ویدیو |
| `sendAnimation(...)` | انیمیشن / گیف |
| `sendVoice(...)` | پیام صوتی |
| `sendVideoNote(chatId, file, extra)` | ویدیو نوت (دایره‌ای) |
| `sendSticker(chatId, file, extra)` | استیکر |
| `sendMediaGroup(chatId, media)` | آلبوم (۲ تا ۱۰ رسانه) |
| `sendLocation(chatId, latitude, longitude, extra)` | موقعیت مکانی |
| `sendContact(chatId, phoneNumber, firstName, extra)` | مخاطب |

```js
await bot.sendPhoto(chatId, fromPath('cat.jpg'), 'گربه‌ی من');
await bot.sendDocument(chatId, fromUrl('https://example.com/a.pdf'));
```

#### `sendFile(chatId, file, caption, extra)`
نوع فایل را از **پسوند** تشخیص می‌دهد و متد مناسب را فراخوانی می‌کند:

| پسوند | روش ارسال |
|---|---|
| `jpg`، `jpeg`، `png`، `webp` | عکس |
| `gif` | انیمیشن |
| `mp4`، `mov`، `mkv`، `webm` | ویدیو |
| `mp3`، `m4a`، `wav`، `flac` | صوت |
| `ogg`، `oga`، `opus` | پیام صوتی |
| سایر | سند |

---

### ویرایش و حذف

#### `editText(chatId, messageId, text, ...opts)`
ویرایش متن پیام. اگر محتوا تغییری نکرده باشد خطا نمی‌دهد و `null` برمی‌گرداند؛ پس پیش از استفاده از نتیجه `null` بودن آن را بررسی کنید.

#### `editKeyboard(chatId, messageId, markup)`
جایگزینی کیبورد شیشه‌ای پیام. با دادن `null` کیبورد حذف می‌شود.

#### `editMessageText`، `editMessageCaption`، `editMessageMedia`، `editMessageReplyMarkup`
نسخه‌های سطح پایین ویرایش که پاسخ سرور را همان‌طور برمی‌گردانند.

#### `deleteMessage(chatId, messageId)` و `deleteMessages(chatId, ...ids)`
حذف یک یا چند پیام. در `deleteMessages` همه‌ی پیام‌ها تلاش می‌شوند و در پایان اولین خطا پرتاب می‌شود.

---

### دکمه‌های شیشه‌ای (Callback)

#### `answerCallback(callbackId, text, alert)`
پاسخ به کلیک دکمه؛ با `text` یک پیام کوچک (Toast) و با `alert = true` یک پنجره‌ی هشدار نشان داده می‌شود.

#### `answerCallbackQuery(id, options)`
نسخه‌ی سطح پایین با گزینه‌های دلخواه (به‌صورت `snake_case`).

> اگر `autoAnswer` فعال باشد و شما پاسخ نداده باشید، کتابخانه خودکار پاسخ خالی می‌دهد.

---

### مکالمه‌ی چندمرحله‌ای (پرسش و پاسخ)

#### `waitForMessage(chatId, userId, timeoutMs)`
تا رسیدن پیام بعدیِ **همان کاربر در همان چت** منتظر می‌ماند و آن پیام را برمی‌گرداند. اگر مهلت تمام شود `TimeoutError` پرتاب می‌شود.

- دستورها (پیام‌هایی که با `/` شروع می‌شوند) توسط این متد **مصرف نمی‌شوند**، تا کاربر بتواند مثلاً `/cancel` بزند.
- برای یک کاربر و چت هم‌زمان فقط یک انتظار فعال مجاز است.

#### `ask(chatId, userId, prompt, timeoutMs)`
یک سؤال می‌فرستد و متن پاسخ کاربر را برمی‌گرداند. در `Ctx` نسخه‌ی کوتاه‌تر `c.ask(prompt, timeoutMs)` هم هست:

```js
bot.cmd('register', async (c) => {
  try {
    const name = await c.ask('نام شما چیست؟', 60000);
    const age = await c.ask('سن شما؟', 60000);
    await c.reply(`ثبت شد: ${name} - ${age}`);
  } catch (err) {
    if (err instanceof TimeoutError) return c.reply('مهلت تمام شد.');
    throw err;
  }
});
```

---

### دانلود فایل

#### `downloadTo(fileId, writable)`
دانلود به‌صورت جریانی داخل هر Writable Stream. سقف حجم ۲۰ مگابایت است (`MAX_DOWNLOAD_SIZE`).

#### `downloadToFile(fileId, destination)`
دانلود مستقیم روی دیسک؛ ابتدا در فایل موقت نوشته و پس از موفقیت جابه‌جا می‌شود، پس فایل ناقص باقی نمی‌ماند.

#### `downloadFile(fileId, destination)`
دانلود به حافظه و برگرداندن `Buffer` (و در صورت پر بودن `destination`، ذخیره روی دیسک).

#### `getFile(fileId)`
دریافت اطلاعات فایل (مسیر و حجم) روی سرور.

---

### آپدیت‌ها و اطلاعات بات

| متد | توضیح |
|---|---|
| `getUpdates(offset, limit, timeout, allowed)` | دریافت دستی آپدیت‌ها (Long Poll) |
| `getMe()` | اطلاعات بات |
| `me()` | مثل `getMe` ولی نتیجه کش می‌شود و `bot.username` را هم پر می‌کند (برای تشخیص دستورهای گروه استفاده می‌شود) |

---

### وبهوک (متدهای سطح پایین)

| متد | توضیح |
|---|---|
| `setWebhook(params, certificate)` | ثبت وبهوک (`params` می‌تواند رشته‌ی آدرس یا شیء پارامترها باشد) |
| `deleteWebhook(dropPending)` | حذف وبهوک |
| `getWebhookInfo()` | وضعیت وبهوک |

---

### شیء `Ctx`

شیء `Ctx` به هر هندلر مسیریاب داده می‌شود.

**ویژگی‌ها:**

| ویژگی | توضیح |
|---|---|
| `c.bot` | خود بات |
| `c.update` | آپدیت کامل |
| `c.message` | پیام (برای کلیک دکمه: پیامی که دکمه روی آن است) |
| `c.callback` | اطلاعات کلیک (فقط در آپدیت‌های دکمه) |
| `c.edited` | آیا پیام ویرایش‌شده است |
| `c.chatId` | شناسه‌ی چت |
| `c.userId` | شناسه‌ی فرستنده |
| `c.sender` | شیء کاربر فرستنده |
| `c.text` | متن (یا کپشن) پیام |
| `c.data` | داده‌ی دکمه‌ی کلیک‌شده |
| `c.command` | نام دستور بدون `/` |
| `c.args` | آرگومان‌های بعد از دستور به‌صورت آرایه |
| `c.argString` | همه‌ی متن بعد از دستور |

**متدها:**

| متد | توضیح |
|---|---|
| `c.send(text, ...opts)` | ارسال پیام به همان چت |
| `c.reply(text, ...opts)` | ریپلای به پیام |
| `c.replyHTML(text, ...opts)` | ریپلای با HTML |
| `c.sendFile(file, caption)` | ارسال فایل با تشخیص خودکار نوع |
| `c.edit(text, ...opts)` | ویرایش پیام جاری (مناسب بعد از کلیک دکمه) |
| `c.editKeyboard(markup)` | تغییر کیبورد پیام جاری |
| `c.delete()` | حذف پیام جاری |
| `c.answer(text, alert)` | پاسخ به کلیک دکمه |
| `c.typing()` | نمایش «در حال نوشتن...» |
| `c.ask(prompt, timeoutMs)` | پرسش از کاربر و دریافت پاسخ |
| `c.set(key, value)` / `c.get(key)` | ذخیره‌ی داده‌ی موقت بین میدلورها و هندلر |

---

## متدهای کمکی

متدهای زیر برای راحتی کار هستند و استفاده از آن‌ها اجباری نیست.

### گزینه‌های ارسال

| تابع | توضیح |
|---|---|
| `optHTML()` | `parseMode = HTML` |
| `optMarkdown()` | `parseMode = MarkdownV2` |
| `optKeyboard(markup)` | افزودن کیبورد |
| `optReplyTo(id)` | ریپلای به پیام (با اجازه‌ی ارسال در صورت حذف پیام مقصد) |
| `optNoPreview()` | غیرفعال‌کردن پیش‌نمایش لینک |
| `mergeOpts(...opts)` | ترکیب چند شیء گزینه |

### کیبوردها

**کیبورد شیشه‌ای (Inline):**

| تابع | توضیح |
|---|---|
| `btn(text, data)` | دکمه‌ی Callback (داده حداکثر ۶۴ بایت) |
| `urlBtn(text, url)` | دکمه‌ی لینک |
| `newButton(text, data, url)` | ساخت دکمه با اعتبارسنجی طول داده (خطا می‌دهد اگر بیش از ۶۴ بایت باشد) |
| `inlineRow(...btns)` | همه‌ی دکمه‌ها در یک ردیف |
| `inlineGrid(cols, ...btns)` | چینش دکمه‌ها با `cols` ستون |
| `inlineKeyboard(...rows)` | ساخت کیبورد از ردیف‌ها |
| `addRow(kb, ...btns)` | کپی کیبورد با یک ردیف اضافه |
| `confirmKeyboard(yesText, yesData, noText, noData)` | کیبورد بله/خیر |
| `paginationRow(prefix, page, total)` | ردیف «قبلی / صفحه / بعدی» |

```js
const kb = addRow(
  inlineGrid(2, btn('الف', 'pick:a'), btn('ب', 'pick:b'), btn('ج', 'pick:c')),
  ...paginationRow('list', 2, 5),
);
await bot.sendKeyboard(chatId, 'یکی را انتخاب کنید', kb);
```

**داده‌ی دکمه:**

| تابع | توضیح |
|---|---|
| `callbackData(prefix, ...parts)` | ساخت داده، مثلاً `callbackData('page', 3)` ← `page:3` |
| `parseCallbackData(data)` | برمی‌گرداند `{ prefix, args }` |

**کیبورد معمولی (Reply):**

| تابع | توضیح |
|---|---|
| `textKeyboard(...rows)` | کیبورد متنی ساده؛ هر ردیف آرایه‌ای از برچسب‌هاست |
| `contactRequestKeyboard(label)` | دکمه‌ی درخواست شماره‌ی تماس کاربر |
| `locationRequestKeyboard(label)` | دکمه‌ی درخواست موقعیت مکانی |
| `replyKeyboard(rows, { resize, oneTime, placeholder })` | ساخت دستی |
| `hideKeyboard()` | حذف کیبورد معمولی |

### توابع کمکی پیام، کاربر و چت

**شیء `message`:**

| تابع | توضیح |
|---|---|
| `message.content(m)` | متن یا در صورت نبود، کپشن |
| `message.time(m)` | زمان ارسال به‌صورت `Date` |
| `message.isCommand(m)` | آیا پیام دستور است |
| `message.command(m)` | نام دستور (حروف کوچک، بدون `/` و بدون `@bot`) |
| `message.args(m)` | آرگومان‌های دستور |
| `message.mediaType(m)` | `photo`، `document`، `video`، `audio`، `voice`، `animation`، `video_note`، `sticker` یا رشته‌ی خالی |
| `message.fileId(m)` | `file_id` رسانه‌ی پیوست (برای عکس: بزرگ‌ترین اندازه) |

**شیء `user` و `chat`:**

| تابع | توضیح |
|---|---|
| `user.fullName(u)` | نام و نام خانوادگی |
| `user.idString(u)` | شناسه به‌صورت رشته |
| `chat.idString(c)` | شناسه‌ی چت به‌صورت رشته |
| `chat.isPrivate(c)` | آیا چت خصوصی است |
| `chat.isGroup(c)` | آیا گروه یا سوپرگروه است |

**توابع مستقل:**

| تابع | توضیح |
|---|---|
| `idString(v)` | تبدیل هر شناسه به رشته |
| `parseCommand(text, botUsername)` | برمی‌گرداند `{ command, args }` یا `null` |

### نمایش وضعیت و کارهای زمان‌بر

| متد | توضیح |
|---|---|
| `typing(chatId)` | نمایش «در حال نوشتن...» |
| `sendChatAction(chatId, action)` | نمایش وضعیت دلخواه (مثل `typing` یا `upload_document`) |
| `withAction(chatId, action, fn)` | وضعیت را هر ۴ ثانیه تازه می‌کند تا `fn` تمام شود و نتیجه‌ی `fn` را برمی‌گرداند |

```js
const result = await bot.withAction(chatId, 'typing', async () => {
  return await slowWork();
});
await bot.sendText(chatId, result);
```

### ارسال گروهی

#### `broadcast(chatIds, text, ...opts)`
ارسال یک پیام به چندین چت با سرعت حدود ۲۵ پیام در ثانیه. آرایه‌ای برمی‌گرداند که برای هر چت `{ chatId, error }` دارد (در صورت موفقیت `error` برابر `null` است). کاربرانی که بات را بلاک کرده‌اند به‌صورت خطای `403` گزارش می‌شوند.

### منوی دستورها

| متد | توضیح |
|---|---|
| `setCommands(...cmds)` | ثبت سریع منوی دستورها؛ هر مورد به شکل `{ command, description }` |
| `setMyCommands(cmds, extra)` | نسخه‌ی کامل با پارامتر اضافه |
| `getMyCommands(extra)` | دریافت منو |
| `deleteMyCommands(extra)` | حذف منو |

### متدهای پشتیبان گفتگو

| متد | توضیح |
|---|---|
| `getChat(chatId)` | اطلاعات چت |
| `pinChatMessage(chatId, messageId)` | سنجاق‌کردن پیام |
| `unpinChatMessage(chatId, messageId)` | برداشتن سنجاق (بدون `messageId` سنجاق‌های کلی) |
| `getUserProfilePhotos(userId, offset, limit)` | تصاویر پروفایل کاربر |
| `getStickerSet(name)` | مجموعه‌ی استیکر |
| `logOut()` / `close()` | خروج از سرور / بستن نمونه‌ی بات |

### متن و فرار از نویسه‌ها

| تابع | توضیح |
|---|---|
| `escapeHTML(text)` | فرار از `&`، `<` و `>` |
| `escapeMarkdownV2(text)` | فرار از نویسه‌های خاص MarkdownV2 |
| `splitText(text, limit)` | تقسیم متن بلند به تکه‌های حداکثر `limit` نویسه‌ای |

### ثابت‌ها

| ثابت | مقدار |
|---|---|
| `DEFAULT_BASE_URL` | `https://api.splus.ir` |
| `MAX_DOWNLOAD_SIZE` | ۲۰ مگابایت |
| `MAX_MESSAGE_LENGTH` | ۴۰۹۶ نویسه |
| `WEBHOOK_PORTS` | `[443, 80, 88, 8443]` |

---

## مدیریت خطا

خطاهای API از نوع `SplusError` هستند:

| ویژگی | توضیح |
|---|---|
| `message` | متن کامل خطا همراه با کد، مثل `[403] Forbidden` |
| `description` | توضیح خام خطا از سرور |
| `code` | کد خطا (مثلاً `400`، `403`، `429`) |
| `response` | پاسخ خام سرور |
| `retryAfter` | مدت پیشنهادی انتظار (ثانیه) هنگام خطای ۴۲۹ |

**توابع کمکی بررسی خطا:**

| تابع | توضیح |
|---|---|
| `isRateLimited(err)` | خطای ۴۲۹ (فشار بیش‌ازحد) |
| `isForbidden(err)` | خطای ۴۰۳ (بات بلاک شده یا دسترسی ندارد) |
| `isNotModified(err)` | ویرایش بدون تغییر محتوا |

```js
try {
  await bot.sendText(chatId, 'سلام');
} catch (err) {
  if (isForbidden(err)) {
    // کاربر بات را بلاک کرده؛ از فهرست حذفش کنید
  } else {
    throw err;
  }
}
```

خطای تمام‌شدن مهلت `waitForMessage` و `ask` از نوع `TimeoutError` است.

**سیاست ریتری:**

- خطای شبکه‌ی گذرا (تایم‌اوت، قطع اتصال): تلاش مجدد با backoff نمایی
- خطای `429`: انتظار به‌اندازه‌ی `retryAfter` و تلاش مجدد
- خطای `5xx`: تلاش مجدد با backoff نمایی
- خطای `4xx` دیگر: بدون ریتری، بلافاصله پرتاب می‌شود
- اگر مدت انتظار پیشنهادی سرور بیش از یک دقیقه باشد، ریتری انجام نمی‌شود و خطا پرتاب می‌شود

---

## نکات مهم و بهینه‌سازی

- **از `Ctx` استفاده کنید:** کد کوتاه‌تر می‌شود و میدلور و `ask` در دسترس است.
- **همیشه `await` کنید.** فراموش‌کردن `await` روی متدهای ارسال باعث می‌شود خطاها گم شوند و ترتیب پیام‌ها به‌هم بخورد.
- **ارسال گروهی را با `broadcast` یا تنظیم `globalRate` انجام دهید** تا خطای ۴۲۹ نگیرید.
- **شناسه‌ها را با `idString()` به رشته تبدیل کنید** هنگام مقایسه یا استفاده به‌عنوان کلید.
- **`callback_data` حداکثر ۶۴ بایت است.** برای داده‌ی بزرگ‌تر یک شناسه‌ی کوتاه بفرستید و داده را در پایگاه‌داده نگه دارید.
- **توکن بات را در کد ننویسید.** از متغیر محیطی استفاده کنید:

```js
const bot = new Bot(process.env.BOT_TOKEN);
```

- **توکن در پیام‌های خطا مخفی می‌شود** (به‌جای آن `<token>` چاپ می‌شود)، اما همچنان آن را در جای دیگری منتشر نکنید.
- **در وبهوک از `secretToken` و HTTPS استفاده کنید** و آدرس وبهوک را عمومی نکنید.
- **خاموشی تمیز:** با `bot.start()` یا `bot.stop()`، پردازش‌های در حال اجرا تا `shutdownTimeout` فرصت تمام‌شدن دارند.

---

## پشتیبانی

برای گزارش مشکل، پیشنهاد ویژگی جدید یا سؤال، به گروه پشتیبانی سازنده در سروش پلاس مراجعه کنید:

**آیدی گروه پشتیبانی:** `@SupportRyan`

---

</div>
