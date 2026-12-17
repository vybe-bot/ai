import {
  APICallError,
  InvalidPromptError,
  LoadAPIKeyError,
  NoObjectGeneratedError,
  RetryError,
  TypeValidationError,
} from "ai";
import type {
  AIErrorHandler,
  AIErrorMessageOptions,
  AIErrorReason,
} from "./types.js";
import { SDK_VERSION } from "./version.js";

export const AI_UNAVAILABLE_MESSAGE =
  "AI is unavailable right now. Please try again later.";

export interface AIErrorDetails {
  readonly reason?: AIErrorReason;
  readonly status?: number;
  readonly code?: string;
  readonly requestId?: string;
  readonly retryAfterMs?: number;
  readonly cause?: unknown;
}

export class AIError extends Error {
  readonly reason: AIErrorReason;
  readonly status?: number;
  readonly code?: string;
  readonly requestId?: string;
  readonly retryAfterMs?: number;

  constructor(message: string, details: AIErrorDetails = {}) {
    super(message, details.cause !== undefined ? { cause: details.cause } : undefined);
    this.name = "AIError";
    this.reason = details.reason ?? "bad_request";
    this.status = details.status;
    this.code = details.code;
    this.requestId = details.requestId;
    this.retryAfterMs = details.retryAfterMs;
  }
}

export class AIConfigError extends AIError {
  constructor(message: string, details: AIErrorDetails = {}) {
    super(message, { reason: "not_configured", code: "config_error", ...details });
    this.name = "AIConfigError";
  }
}

export class AIAuthError extends AIError {
  constructor(message: string, details: AIErrorDetails = {}) {
    super(message, { reason: "auth", code: "invalid_api_key", ...details });
    this.name = "AIAuthError";
  }
}

export class AIInsufficientCreditsError extends AIError {
  constructor(message: string, details: AIErrorDetails = {}) {
    super(message, {
      reason: "insufficient_credits",
      status: 402,
      code: "insufficient_credits",
      ...details,
    });
    this.name = "AIInsufficientCreditsError";
  }
}

export class AIRateLimitError extends AIError {
  constructor(message: string, details: AIErrorDetails = {}) {
    super(message, {
      reason: "rate_limited",
      status: 429,
      code: "rate_limited",
      ...details,
    });
    this.name = "AIRateLimitError";
  }
}

export class AIRequestError extends AIError {
  constructor(message: string, details: AIErrorDetails = {}) {
    super(message, { reason: "bad_request", code: "bad_request", ...details });
    this.name = "AIRequestError";
  }
}

export class AIUpstreamError extends AIError {
  constructor(message: string, details: AIErrorDetails = {}) {
    super(message, { reason: "upstream", code: "upstream_error", ...details });
    this.name = "AIUpstreamError";
  }
}

const UNAVAILABLE_REASONS: ReadonlySet<AIErrorReason> = new Set([
  "insufficient_credits",
  "spend_cap_reached",
  "rate_limited",
  "auth",
  "upstream",
  "network",
]);

export function isAIUnavailable(error: unknown): boolean {
  return error instanceof AIError && UNAVAILABLE_REASONS.has(error.reason);
}

const DEFAULT_LOG_WINDOW_MS = 60_000;
const lastLoggedByReason = new Map<AIErrorReason, number>();

export function defaultAIErrorHandler(
  error: AIError,
  context?: { readonly model?: string },
): void {
  const now = Date.now();
  const prev = lastLoggedByReason.get(error.reason);
  if (prev !== undefined && now - prev < DEFAULT_LOG_WINDOW_MS) {
    return;
  }
  lastLoggedByReason.set(error.reason, now);
  console.warn(
    `[@vybebot/ai] reason=${error.reason} code=${error.code ?? "-"} status=${error.status ?? "-"} requestId=${error.requestId ?? "-"} model=${context?.model ?? "-"} sdk=@vybebot/ai/${SDK_VERSION}`,
  );
}

let globalErrorHandler: AIErrorHandler | false | undefined;

export function setAIErrorHandler(handler: AIErrorHandler | false | undefined): void {
  globalErrorHandler = handler;
}

export function getGlobalAIErrorHandler(): AIErrorHandler | false | undefined {
  return globalErrorHandler;
}

export function resetErrorLogRateLimitForTest(): void {
  lastLoggedByReason.clear();
}

const MEMBER_UNAVAILABLE_LOCALE_MESSAGES: Readonly<Record<string, string>> = {
  en: AI_UNAVAILABLE_MESSAGE,
  es: "La IA no está disponible en este momento. Inténtalo de nuevo más tarde.",
  pt: "A IA está indisponível no momento. Tente novamente mais tarde.",
  fr: "L'IA est indisponible pour le moment. Veuillez réessayer plus tard.",
  de: "KI ist derzeit nicht verfügbar. Bitte versuche es später erneut.",
  ja: "現在AIを利用できません。しばらくしてからもう一度お試しください。",
  ar: "الذكاء الاصطناعي غير متاح حالياً. يرجى المحاولة مرة أخرى لاحقاً.",
  id: "AI sedang tidak tersedia saat ini. Silakan coba lagi nanti.",
  vi: "AI hiện không khả dụng. Vui lòng thử lại sau.",
  tr: "Yapay zeka şu anda kullanılamıyor. Lütfen daha sonra tekrar deneyin.",
  ru: "ИИ сейчас недоступен. Пожалуйста, повторите попытку позже.",
  hi: "AI अभी उपलब्ध नहीं है। कृपया बाद में पुनः प्रयास करें।",
};

const MEMBER_RATE_LIMIT_LOCALE_MESSAGES: Readonly<Record<string, string>> = {
  en: "Too many AI requests right now. Please wait a moment and try again.",
  es: "Demasiadas solicitudes de IA ahora mismo. Espera un momento e inténtalo de nuevo.",
  pt: "Muitas solicitações de IA agora. Aguarde um momento e tente novamente.",
  fr: "Trop de requêtes IA pour le moment. Veuillez patienter un instant et réessayer.",
  de: "Gerade zu viele KI-Anfragen. Bitte warte einen Moment und versuche es erneut.",
  ja: "現在AIへのリクエストが多すぎます。少し待ってからもう一度お試しください。",
  ar: "عدد طلبات الذكاء الاصطناعي كبير جداً الآن. يرجى الانتظار لحظة والمحاولة مجدداً.",
  id: "Terlalu banyak permintaan AI saat ini. Tunggu sebentar lalu coba lagi.",
  vi: "Quá nhiều yêu cầu AI lúc này. Vui lòng đợi một chút rồi thử lại.",
  tr: "Şu anda çok fazla yapay zeka isteği var. Lütfen bir süre bekleyip tekrar deneyin.",
  ru: "Сейчас слишком много запросов к ИИ. Пожалуйста, подождите и попробуйте снова.",
  hi: "अभी बहुत अधिक AI अनुरोध हैं। कृपया कुछ देर प्रतीक्षा करें और पुनः प्रयास करें।",
};

const MEMBER_ABORTED_LOCALE_MESSAGES: Readonly<Record<string, string>> = {
  en: "The AI request was cancelled.",
  es: "La solicitud de IA fue cancelada.",
  pt: "A solicitação de IA foi cancelada.",
  fr: "La requête IA a été annulée.",
  de: "Die KI-Anfrage wurde abgebrochen.",
  ja: "AIリクエストはキャンセルされました。",
  ar: "تم إلغاء طلب الذكاء الاصطناعي.",
  id: "Permintaan AI dibatalkan.",
  vi: "Yêu cầu AI đã bị hủy.",
  tr: "Yapay zeka isteği iptal edildi.",
  ru: "Запрос к ИИ был отменён.",
  hi: "AI अनुरोध रद्द कर दिया गया था।",
};

const MEMBER_REQUEST_ERROR_LOCALE_MESSAGES: Readonly<Record<string, string>> = {
  en: "That request could not be processed by AI. Please try a different input.",
  es: "La IA no pudo procesar esa solicitud. Prueba con otro mensaje.",
  pt: "Não foi possível processar essa solicitação com a IA. Tente outra entrada.",
  fr: "Cette requête n'a pas pu être traitée par l'IA. Veuillez essayer autrement.",
  de: "Diese Anfrage konnte von der KI nicht verarbeitet werden. Bitte versuche eine andere Eingabe.",
  ja: "AIはそのリクエストを処理できませんでした。別の入力をお試しください。",
  ar: "تعذر على الذكاء الاصطناعي معالجة هذا الطلب. يرجى تجربة إدخال مختلف.",
  id: "Permintaan tersebut tidak dapat diproses oleh AI. Silakan coba input lain.",
  vi: "AI không thể xử lý yêu cầu đó. Vui lòng thử nội dung khác.",
  tr: "Bu istek yapay zeka tarafından işlenemedi. Lütfen farklı bir girdi deneyin.",
  ru: "ИИ не смог обработать этот запрос. Пожалуйста, попробуйте другой ввод.",
  hi: "AI उस अनुरोध को संसाधित नहीं कर सका। कृपया कोई अन्य इनपुट आज़माएँ।",
};

const OWNER_MESSAGES: Readonly<Record<AIErrorReason, Readonly<Record<string, string>>>> = {
  insufficient_credits: {
    en: "Your workspace is out of VybeBot AI credits. Top up in Billing.",
    es: "Tu espacio de trabajo se quedó sin créditos de VybeBot AI. Recarga en Facturación.",
    pt: "Seu workspace ficou sem créditos de VybeBot AI. Recarregue em Cobrança.",
    fr: "Votre espace de travail n'a plus de crédits VybeBot AI. Rechargez dans Facturation.",
    de: "Deinem Workspace fehlen VybeBot AI-Credits. Lade sie unter Abrechnung auf.",
    ja: "ワークスペースのVybeBot AIクレジットが不足しています。請求設定からチャージしてください。",
    ar: "نفدت أرصدة VybeBot AI في مساحة العمل الخاصة بك. قم بالشحن من الفوترة.",
    id: "Kredit VybeBot AI workspace Anda habis. Isi ulang di menu Billing.",
    vi: "Không gian làm việc đã hết tín dụng VybeBot AI. Hãy nạp thêm trong mục Thanh toán.",
    tr: "Çalışma alanınızın VybeBot AI kredisi bitti. Faturalandırma bölümünden yükleyin.",
    ru: "В рабочем пространстве закончились кредиты VybeBot AI. Пополните баланс в разделе Биллинг.",
    hi: "आपके वर्कस्पेस में VybeBot AI क्रेडिट समाप्त हो गए हैं। बिलिंग में टॉप-अप करें।",
  },
  spend_cap_reached: {
    en: "This bot reached its monthly VybeBot AI spend cap. Raise the limit in the bot's AI connector settings.",
    es: "Este bot alcanzó su límite mensual de gasto de VybeBot AI. Aumenta el límite en la configuración del conector de IA.",
    pt: "Este bot atingiu o limite mensal de gastos de VybeBot AI. Aumente o limite nas configurações do conector de IA.",
    fr: "Ce bot a atteint son plafond mensuel VybeBot AI. Augmentez la limite dans les paramètres du connecteur IA.",
    de: "Dieser Bot hat sein monatliches VybeBot AI-Ausgabenlimit erreicht. Erhöhe das Limit in den AI-Connector-Einstellungen.",
    ja: "このボットは月間のVybeBot AI利用上限に達しました。AIコネクタ設定から上限を引き上げてください。",
    ar: "وصل هذا البوت إلى الحد الشهري للإنفاق في VybeBot AI. ارفع الحد من إعدادات موصل الذكاء الاصطناعي.",
    id: "Bot ini mencapai batas pengeluaran bulanan VybeBot AI. Naikkan batasnya di pengaturan konektor AI bot.",
    vi: "Bot này đã chạm giới hạn chi tiêu VybeBot AI hằng tháng. Hãy tăng giới hạn trong cài đặt trình kết nối AI.",
    tr: "Bu bot aylık VybeBot AI harcama sınırına ulaştı. Botun AI bağlayıcı ayarlarından limiti artırın.",
    ru: "Этот бот достиг месячного лимита расходов VybeBot AI. Увеличьте лимит в настройках AI-коннектора бота.",
    hi: "इस बॉट ने अपनी मासिक VybeBot AI खर्च सीमा पूरी कर ली है। बॉट की AI कनेक्टर सेटिंग में सीमा बढ़ाएँ।",
  },
  rate_limited: {
    en: "AI requests are being rate-limited by the provider or gateway. Retry shortly or reduce request frequency.",
    es: "El proveedor o la pasarela está limitando las solicitudes de IA. Reintenta pronto o reduce la frecuencia.",
    pt: "As solicitações de IA estão sendo limitadas pelo provedor ou gateway. Tente em breve ou reduza a frequência.",
    fr: "Les requêtes IA sont limitées par le fournisseur ou la passerelle. Réessayez bientôt ou réduisez la fréquence.",
    de: "KI-Anfragen werden vom Anbieter oder Gateway gedrosselt. Versuche es bald erneut oder senke die Frequenz.",
    ja: "プロバイダーまたはゲートウェイによってレート制限されています。少し待つか頻度を下げてください。",
    ar: "يتم تقييد معدل طلبات الذكاء الاصطناعي من المزود أو البوابة. أعد المحاولة قريباً أو قلل التكرار.",
    id: "Permintaan AI terkena batas laju oleh penyedia atau gateway. Coba lagi sebentar atau kurangi frekuensinya.",
    vi: "Các yêu cầu AI đang bị giới hạn tốc độ bởi nhà cung cấp hoặc gateway. Hãy thử lại sau hoặc giảm tần suất.",
    tr: "Yapay zeka istekleri sağlayıcı veya ağ geçidi tarafından hız sınırına takıldı. Kısa süre sonra tekrar deneyin veya sıklığı azaltın.",
    ru: "Запросы к ИИ ограничены по частоте провайдером или шлюзом. Повторите позже или снизьте частоту.",
    hi: "प्रदाता या गेटवे द्वारा AI अनुरोध दर-सीमित किए जा रहे हैं। शीघ्र ही पुनः प्रयास करें या आवृत्ति कम करें।",
  },
  auth: {
    en: "AI authentication failed (invalid or revoked API key). Check your VybeBot AI connector or AI_API_KEY env var.",
    es: "Falló la autenticación de IA (clave API inválida o revocada). Revisa el conector de VybeBot AI o AI_API_KEY.",
    pt: "Falha na autenticação de IA (chave API inválida ou revogada). Verifique o conector VybeBot AI ou AI_API_KEY.",
    fr: "Échec de l'authentification IA (clé API invalide ou révoquée). Vérifiez le connecteur VybeBot AI ou AI_API_KEY.",
    de: "KI-Authentifizierung fehlgeschlagen (ungültiger oder widerrufener API-Key). Prüfe den VybeBot AI-Connector oder AI_API_KEY.",
    ja: "AI認証に失敗しました（APIキーが無効または失効しています）。VybeBot AIコネクタまたはAI_API_KEYを確認してください。",
    ar: "فشلت مصادقة الذكاء الاصطناعي (مفتاح API غير صالح أو ملغى). تحقق من موصل VybeBot AI أو AI_API_KEY.",
    id: "Autentikasi AI gagal (kunci API tidak valid atau dicabut). Periksa konektor VybeBot AI atau variabel AI_API_KEY.",
    vi: "Xác thực AI thất bại (khóa API không hợp lệ hoặc đã thu hồi). Kiểm tra trình kết nối VybeBot AI hoặc AI_API_KEY.",
    tr: "Yapay zeka kimlik doğrulaması başarısız oldu (geçersiz veya iptal edilmiş API anahtarı). VybeBot AI bağlayıcısını veya AI_API_KEY değişkenini kontrol edin.",
    ru: "Ошибка аутентификации ИИ (недействительный или отозванный API-ключ). Проверьте коннектор VybeBot AI или AI_API_KEY.",
    hi: "AI प्रमाणीकरण विफल रहा (अमान्य या रद्द की गई API कुंजी)। अपने VybeBot AI कनेक्टर या AI_API_KEY की जाँच करें।",
  },
  model_unavailable: {
    en: "The configured AI model or alias is not available right now. Check active models or configure a fallback.",
    es: "El modelo o alias de IA configurado no está disponible ahora. Revisa los modelos activos o configura un fallback.",
    pt: "O modelo ou alias de IA configurado não está disponível agora. Verifique os modelos ativos ou configure um fallback.",
    fr: "Le modèle ou l'alias IA configuré est indisponible pour le moment. Vérifiez les modèles actifs ou configurez un repli.",
    de: "Das konfigurierte KI-Modell oder Alias ist derzeit nicht verfügbar. Prüfe aktive Modelle oder konfiguriere ein Fallback.",
    ja: "設定されたAIモデルまたはエイリアスは現在利用できません。有効なモデルを確認するかフォールバックを設定してください。",
    ar: "نموذج الذكاء الاصطناعي أو الاسم المستعار المُعد غير متاح حالياً. تحقق من النماذج النشطة أو أضف بديلاً.",
    id: "Model atau alias AI yang dikonfigurasi sedang tidak tersedia. Periksa model aktif atau atur fallback.",
    vi: "Mô hình hoặc alias AI đã cấu hình hiện không khả dụng. Hãy kiểm tra các mô hình đang hoạt động hoặc cấu hình fallback.",
    tr: "Yapılandırılan yapay zeka modeli veya takma adı şu anda kullanılamıyor. Etkin modelleri kontrol edin veya yedek model ayarlayın.",
    ru: "Настроенная модель или алиас ИИ сейчас недоступны. Проверьте активные модели или настройте fallback.",
    hi: "कॉन्फ़िगर किया गया AI मॉडल या उपनाम अभी उपलब्ध नहीं है। सक्रिय मॉडल जाँचें या फ़ॉलबैक सेट करें।",
  },
  not_configured: {
    en: "AI is not configured. Link the VybeBot AI connector and redeploy, or set AI_PROVIDER and AI_API_KEY.",
    es: "La IA no está configurada. Vincula el conector VybeBot AI y redespliega, o configura AI_PROVIDER y AI_API_KEY.",
    pt: "A IA não está configurada. Vincule o conector VybeBot AI e faça redeploy, ou defina AI_PROVIDER e AI_API_KEY.",
    fr: "L'IA n'est pas configurée. Liez le connecteur VybeBot AI et redéployez, ou définissez AI_PROVIDER et AI_API_KEY.",
    de: "KI ist nicht konfiguriert. Verknüpfe den VybeBot AI-Connector und deploye neu, oder setze AI_PROVIDER und AI_API_KEY.",
    ja: "AIが設定されていません。VybeBot AIコネクタを連携して再デプロイするか、AI_PROVIDERとAI_API_KEYを設定してください。",
    ar: "الذكاء الاصطناعي غير مُعد. اربط موصل VybeBot AI وأعد النشر، أو عيّن AI_PROVIDER و AI_API_KEY.",
    id: "AI belum dikonfigurasi. Hubungkan konektor VybeBot AI lalu deploy ulang, atau atur AI_PROVIDER dan AI_API_KEY.",
    vi: "AI chưa được cấu hình. Hãy liên kết trình kết nối VybeBot AI và deploy lại, hoặc đặt AI_PROVIDER và AI_API_KEY.",
    tr: "Yapay zeka yapılandırılmamış. VybeBot AI bağlayıcısını bağlayıp yeniden dağıtın veya AI_PROVIDER ve AI_API_KEY ayarlayın.",
    ru: "ИИ не настроен. Подключите коннектор VybeBot AI и сделайте редеплой или задайте AI_PROVIDER и AI_API_KEY.",
    hi: "AI कॉन्फ़िगर नहीं है। VybeBot AI कनेक्टर लिंक करके पुनः डिप्लॉय करें, या AI_PROVIDER और AI_API_KEY सेट करें।",
  },
  bad_request: {
    en: "The AI request was rejected as invalid (4xx or local prompt/schema validation error). Check request parameters and logs.",
    es: "La solicitud de IA fue rechazada como inválida (error 4xx o de validación local). Revisa los parámetros y registros.",
    pt: "A solicitação de IA foi rejeitada como inválida (erro 4xx ou validação local). Verifique os parâmetros e logs.",
    fr: "La requête IA a été rejetée comme invalide (erreur 4xx ou validation locale). Vérifiez les paramètres et les logs.",
    de: "Die KI-Anfrage wurde als ungültig abgelehnt (4xx- oder lokaler Validierungsfehler). Prüfe Parameter und Logs.",
    ja: "AIリクエストが無効として拒否されました（4xxまたはローカル検証エラー）。リクエスト引数とログを確認してください。",
    ar: "تم رفض طلب الذكاء الاصطناعي لعدم صلاحيته (خطأ 4xx أو تحقق محلي). راجع المعاملات والسجلات.",
    id: "Permintaan AI ditolak karena tidak valid (error 4xx atau validasi lokal). Periksa parameter dan log.",
    vi: "Yêu cầu AI bị từ chối vì không hợp lệ (lỗi 4xx hoặc kiểm tra cục bộ). Hãy kiểm tra tham số và nhật ký.",
    tr: "Yapay zeka isteği geçersiz olduğu için reddedildi (4xx veya yerel doğrulama hatası). İstek parametrelerini ve günlükleri kontrol edin.",
    ru: "Запрос к ИИ отклонён как некорректный (ошибка 4xx или локальная валидация). Проверьте параметры и логи.",
    hi: "AI अनुरोध अमान्य होने के कारण अस्वीकार किया गया (4xx या स्थानीय सत्यापन त्रुटि)। पैरामीटर और लॉग जाँचें।",
  },
  upstream: {
    en: "The upstream AI provider or gateway returned a server error (5xx). Check status or retry shortly.",
    es: "El proveedor de IA o la pasarela devolvió un error del servidor (5xx). Reintenta pronto.",
    pt: "O provedor de IA ou gateway retornou um erro de servidor (5xx). Tente novamente em breve.",
    fr: "Le fournisseur IA ou la passerelle a renvoyé une erreur serveur (5xx). Réessayez bientôt.",
    de: "Der vorgelagerte KI-Anbieter oder das Gateway hat einen Serverfehler (5xx) gemeldet. Bitte bald erneut versuchen.",
    ja: "上流のAIプロバイダーまたはゲートウェイでサーバーエラー（5xx）が発生しました。しばらくして再試行してください。",
    ar: "أرجع مزود الذكاء الاصطناعي أو البوابة خطأ خادم (5xx). أعد المحاولة قريباً.",
    id: "Penyedia AI atau gateway mengembalikan error server (5xx). Coba lagi sebentar lagi.",
    vi: "Nhà cung cấp AI hoặc gateway trả về lỗi máy chủ (5xx). Vui lòng thử lại sau.",
    tr: "Üst akış yapay zeka sağlayıcısı veya ağ geçidi sunucu hatası (5xx) döndürdü. Kısa süre sonra tekrar deneyin.",
    ru: "Вышестоящий ИИ-провайдер или шлюз вернул ошибку сервера (5xx). Повторите попытку позже.",
    hi: "अपस्ट्रीम AI प्रदाता या गेटवे ने सर्वर त्रुटि (5xx) लौटाई। शीघ्र ही पुनः प्रयास करें।",
  },
  network: {
    en: "Network error reaching the AI endpoint. Verify connectivity and base URL.",
    es: "Error de red al conectar con el endpoint de IA. Verifica la conectividad y la URL base.",
    pt: "Erro de rede ao acessar o endpoint de IA. Verifique a conectividade e a URL base.",
    fr: "Erreur réseau lors de la connexion au point de terminaison IA. Vérifiez la connectivité et l'URL de base.",
    de: "Netzwerkfehler beim Erreichen des KI-Endpunkts. Prüfe Verbindung und Basis-URL.",
    ja: "AIエンドポイントへの接続中にネットワークエラーが発生しました。接続とベースURLを確認してください。",
    ar: "خطأ في الشبكة أثناء الوصول إلى نقطة نهاية الذكاء الاصطناعي. تحقق من الاتصال وعنوان URL الأساسي.",
    id: "Terjadi error jaringan saat menghubungi endpoint AI. Periksa konektivitas dan base URL.",
    vi: "Lỗi mạng khi kết nối tới điểm cuối AI. Hãy kiểm tra kết nối và base URL.",
    tr: "Yapay zeka uç noktasına ulaşılırken ağ hatası oluştu. Bağlantıyı ve temel URL'yi doğrulayın.",
    ru: "Сетевая ошибка при обращении к AI-эндпоинту. Проверьте соединение и базовый URL.",
    hi: "AI एंडपॉइंट तक पहुँचने में नेटवर्क त्रुटि। कनेक्टिविटी और बेस URL जाँचें।",
  },
  aborted: {
    en: "The AI request was aborted before completion.",
    es: "La solicitud de IA se abortó antes de completarse.",
    pt: "A solicitação de IA foi abortada antes da conclusão.",
    fr: "La requête IA a été interrompue avant son achèvement.",
    de: "Die KI-Anfrage wurde vor Abschluss abgebrochen.",
    ja: "AIリクエストは完了前に中断されました。",
    ar: "تم إيقاف طلب الذكاء الاصطناعي قبل اكتماله.",
    id: "Permintaan AI dihentikan sebelum selesai.",
    vi: "Yêu cầu AI đã bị hủy trước khi hoàn tất.",
    tr: "Yapay zeka isteği tamamlanmadan durduruldu.",
    ru: "Запрос к ИИ был прерван до завершения.",
    hi: "AI अनुरोध पूरा होने से पहले रद्द कर दिया गया था।",
  },
};

function resolveLocale(locale: string | undefined): string {
  if (!locale) return "en";
  const prefix = locale.trim().toLowerCase().split(/[-_]/)[0];
  return prefix && prefix in MEMBER_UNAVAILABLE_LOCALE_MESSAGES ? prefix : "en";
}

export function aiErrorMessage(
  error: unknown,
  options: AIErrorMessageOptions = {},
): string {
  const mapped = error instanceof AIError ? error : mapAISDKError(error);
  const lang = resolveLocale(options.locale);
  const audience = options.audience ?? "member";

  if (audience === "owner") {
    return OWNER_MESSAGES[mapped.reason][lang] ?? OWNER_MESSAGES[mapped.reason].en;
  }

  switch (mapped.reason) {
    case "rate_limited":
      return MEMBER_RATE_LIMIT_LOCALE_MESSAGES[lang] ?? MEMBER_RATE_LIMIT_LOCALE_MESSAGES.en;
    case "aborted":
      return MEMBER_ABORTED_LOCALE_MESSAGES[lang] ?? MEMBER_ABORTED_LOCALE_MESSAGES.en;
    case "bad_request":
      return MEMBER_REQUEST_ERROR_LOCALE_MESSAGES[lang] ?? MEMBER_REQUEST_ERROR_LOCALE_MESSAGES.en;
    case "model_unavailable":
    case "not_configured":
    case "insufficient_credits":
    case "spend_cap_reached":
    case "auth":
    case "upstream":
    case "network":
    default:
      return MEMBER_UNAVAILABLE_LOCALE_MESSAGES[lang] ?? MEMBER_UNAVAILABLE_LOCALE_MESSAGES.en;
  }
}

interface ParsedErrorBody {
  message?: string;
  code?: string;
  type?: string;
}

function parseErrorBody(body: string | undefined): ParsedErrorBody {
  if (!body) return {};
  try {
    const parsed = JSON.parse(body) as Record<string, unknown>;
    const nested =
      parsed && typeof parsed.error === "object" && parsed.error !== null
        ? (parsed.error as Record<string, unknown>)
        : parsed;
    return {
      message: typeof nested.message === "string" ? nested.message : undefined,
      code:
        typeof nested.code === "string"
          ? nested.code
          : typeof nested.status === "string"
            ? nested.status
            : undefined,
      type: typeof nested.type === "string" ? nested.type : undefined,
    };
  } catch {
    return {};
  }
}

function getHeaderCaseInsensitive(
  headers: Record<string, string> | undefined,
  name: string,
): string | undefined {
  if (!headers) return undefined;
  const lower = name.toLowerCase();
  for (const [key, value] of Object.entries(headers)) {
    if (key.toLowerCase() === lower) {
      return value;
    }
  }
  return undefined;
}

function parseRetryAfterMs(headers: Record<string, string> | undefined): number | undefined {
  const retryAfterMs = getHeaderCaseInsensitive(headers, "retry-after-ms");
  if (retryAfterMs) {
    const parsed = Number.parseFloat(retryAfterMs);
    if (!Number.isNaN(parsed) && parsed >= 0) return Math.round(parsed);
  }
  const retryAfter = getHeaderCaseInsensitive(headers, "retry-after");
  if (retryAfter) {
    const seconds = Number.parseFloat(retryAfter);
    if (!Number.isNaN(seconds) && seconds >= 0) return Math.round(seconds * 1000);
    const dateMs = Date.parse(retryAfter);
    if (!Number.isNaN(dateMs)) return Math.max(0, dateMs - Date.now());
  }
  return undefined;
}

const NETWORK_ERROR_CODES = new Set([
  "ECONNREFUSED",
  "ECONNRESET",
  "ENOTFOUND",
  "ETIMEDOUT",
  "EAI_AGAIN",
  "EHOSTUNREACH",
  "ENETUNREACH",
  "EPIPE",
  "UND_ERR_CONNECT_TIMEOUT",
  "UND_ERR_SOCKET",
  "UND_ERR_HEADERS_TIMEOUT",
  "UND_ERR_BODY_TIMEOUT",
]);

function isNetworkError(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  const err = error as { name?: unknown; message?: unknown; code?: unknown; cause?: unknown };
  if (typeof err.code === "string" && NETWORK_ERROR_CODES.has(err.code)) {
    return true;
  }
  if (
    err instanceof TypeError &&
    typeof err.message === "string" &&
    /fetch failed|network|failed to fetch/i.test(err.message)
  ) {
    return true;
  }
  if (
    typeof err.message === "string" &&
    /fetch failed|ECONNREFUSED|ENOTFOUND|ETIMEDOUT|ECONNRESET|socket hang up/i.test(err.message)
  ) {
    return true;
  }
  if (err.cause && err.cause !== error) {
    return isNetworkError(err.cause);
  }
  return false;
}

function isAbortError(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  const err = error as { name?: unknown; code?: unknown };
  return err.name === "AbortError" || err.code === "ABORT_ERR";
}

export function mapAISDKError(error: unknown): AIError {
  if (error instanceof AIError) {
    return error;
  }

  if (RetryError.isInstance(error)) {
    return mapAISDKError(error.lastError);
  }

  if (isAbortError(error)) {
    const message = error instanceof Error ? error.message : "Request aborted";
    return new AIError(message, {
      reason: "aborted",
      code: "aborted",
      cause: error,
    });
  }

  if (LoadAPIKeyError.isInstance(error)) {
    return new AIConfigError(error.message, {
      reason: "not_configured",
      cause: error,
    });
  }

  if (
    InvalidPromptError.isInstance(error) ||
    TypeValidationError.isInstance(error) ||
    NoObjectGeneratedError.isInstance(error)
  ) {
    return new AIRequestError(error.message, {
      reason: "bad_request",
      code: error.name,
      cause: error,
    });
  }

  if (APICallError.isInstance(error)) {
    const status = error.statusCode;
    const headers = error.responseHeaders;
    const requestId =
      getHeaderCaseInsensitive(headers, "x-request-id") ??
      getHeaderCaseInsensitive(headers, "request-id");
    const retryAfterMs = parseRetryAfterMs(headers);
    const body = parseErrorBody(error.responseBody);
    const code = body.code ?? body.type;
    const message = body.message ?? error.message;

    const details: AIErrorDetails = {
      status,
      code,
      requestId,
      retryAfterMs,
      cause: error,
    };

    if (code === "spend_cap_reached") {
      return new AIInsufficientCreditsError(message, {
        ...details,
        status: status ?? 402,
        code: "spend_cap_reached",
        reason: "spend_cap_reached",
      });
    }

    if (
      status === 402 ||
      code === "insufficient_credits" ||
      code === "insufficient_quota"
    ) {
      return new AIInsufficientCreditsError(message, {
        ...details,
        reason: "insufficient_credits",
      });
    }

    if (
      status === 429 ||
      code === "rate_limited" ||
      code === "rate_limit_exceeded"
    ) {
      return new AIRateLimitError(message, {
        ...details,
        reason: "rate_limited",
      });
    }

    if (
      status === 401 ||
      status === 403 ||
      code === "invalid_api_key" ||
      code === "key_suspended" ||
      code === "authentication_error"
    ) {
      return new AIAuthError(message, {
        ...details,
        reason: "auth",
      });
    }

    if (
      status === 404 ||
      code === "model_not_found" ||
      code === "model_unavailable"
    ) {
      return new AIRequestError(message, {
        ...details,
        reason: "model_unavailable",
        code: code ?? "model_unavailable",
      });
    }

    if (
      code === "unsupported_feature" ||
      (status !== undefined && status >= 400 && status < 500)
    ) {
      return new AIRequestError(message, {
        ...details,
        reason: "bad_request",
        code: code ?? "bad_request",
      });
    }

    if (
      (status !== undefined && status >= 500) ||
      code === "upstream_error" ||
      code === "billing_unavailable"
    ) {
      return new AIUpstreamError(message, {
        ...details,
        reason: "upstream",
      });
    }

    if (status === undefined) {
      return new AIUpstreamError(message, {
        ...details,
        reason: "network",
        code: code ?? "network_error",
      });
    }

    return new AIUpstreamError(message, {
      ...details,
      reason: "upstream",
    });
  }

  if (isNetworkError(error)) {
    const message = error instanceof Error ? error.message : String(error);
    return new AIUpstreamError(message, {
      reason: "network",
      code: "network_error",
      cause: error,
    });
  }

  if (error instanceof Error) {
    return new AIUpstreamError(error.message, {
      reason: "upstream",
      cause: error,
    });
  }

  return new AIUpstreamError(String(error), {
    reason: "upstream",
    cause: error,
  });
}
