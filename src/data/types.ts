/**
 * 正規化後のデータ型（docs/03 技術調査と docs/02 設計方針3章に対応）。
 * 紹介文相当（comment）や女優画像は規約上扱わないため、型に含めない。
 */

/** id と名前の対（ジャンル・出演者・シリーズ・メーカー・レーベル・監督） */
export type NamedRef = { id: string; name: string; ruby?: string | null };

/** 配信形式ごとの価格 */
export type Delivery = { type: string; price: number | null; listPrice: number | null };

/** キャンペーン（セール） */
export type Campaign = { title: string; begin: string | null; end: string | null };

/** サンプル動画（公式プレーヤーのURL。サイズ別） */
export type SampleMovie = { sizes: Record<string, string>; pcFlag: number | null; spFlag: number | null };

export type WorkStatus = 'active' | 'gone';

/** 作品 */
export type Work = {
  contentId: string;
  productId: string | null;
  title: string;
  url: string | null;
  affiliateUrl: string | null;
  volumeMin: number | null;
  releasedAt: string | null; // ISO 8601 の日付（YYYY-MM-DD）または日時
  reviewCount: number;
  reviewAvg: number | null;
  priceMin: number | null;
  listPrice: number | null;
  deliveries: Delivery[];
  imageList: string | null;
  imageSmall: string | null;
  imageLarge: string | null;
  sampleImages: string[];
  sampleMovie: SampleMovie | null;
  campaigns: Campaign[];
  genres: NamedRef[];
  actresses: NamedRef[];
  series: NamedRef[];
  makers: NamedRef[];
  labels: NamedRef[];
  directors: NamedRef[];
  rankPosition: number | null;
  fetchedAt: string; // ISO 8601 日時
  status: WorkStatus;
  publishedAt?: string | null; // 初めて公開対象になった日（YYYY-MM-DD、日本時間）。未公開は null（省略も同じ。docs/02 2.3 の残る条件）
};

/** 派生ラベル（docs/02 5.2。「買い時」は 5.4 の価格履歴から） */
export type DerivedLabel =
  | '新作' | '定番' | '高評価' | '長尺' | '短尺' | 'セール中' | '買い時'
  | '初見向け' | 'シリーズ追い向け' | '出演者追い向け';

/** ラベル閾値（既定値は docs/02 5.2 の仮値。新作は第三者レビュー A I6 を受けて 7 日に絞った。買い時は docs/00 2026-11-29） */
export type LabelThresholds = {
  newDays: number;            // 新作: 配信開始からの日数以内
  classicYears: number;       // 定番: 配信開始からの年数以上
  classicReviews: number;     // 定番: レビュー件数以上
  topAvg: number;             // 高評価: 平均以上
  topReviews: number;         // 高評価: 件数以上
  longMin: number;            // 長尺: 分以上
  shortMin: number;           // 短尺: 分以下
  seriesFollow: number;       // シリーズ追い向け: 同シリーズの作品数以上
  actressFollow: number;      // 出演者追い向け: 同出演者の作品数以上
  bargainWindowDays: number;  // 買い時: 最安・最高を見る窓（今日から何日前まで）
  bargainMinSpanDays: number; // 買い時: 最初の観測から今日までの日数以上（短い履歴にはラベルを付けない）
  bargainMinDrop: number;     // 買い時: 窓の最高値が いまの価格 × (1 + この値) 以上（0.2 なら 2 割以上の値下がり）
};

export const DEFAULT_THRESHOLDS: LabelThresholds = {
  newDays: 7, classicYears: 3, classicReviews: 50, topAvg: 4.5, topReviews: 20,
  longMin: 180, shortMin: 60, seriesFollow: 12, actressFollow: 20,
  bargainWindowDays: 90, bargainMinSpanDays: 14, bargainMinDrop: 0.2,
};

/**
 * 価格履歴の 1 行（price_history）。seenOn は日本時間の日付（YYYY-MM-DD）、saleEnd はその日に続いていたキャンペーンの終了日（無ければ null）。
 * 取り込みのたびに「変化があった日」と「変化が無くても 7 日ごと」の行が残る（src/data/price-history.ts）
 */
export type PriceRow = { contentId: string; seenOn: string; priceMin: number | null; listPrice: number | null; saleEnd: string | null };

/** 折れ線の 1 点: [観測日 YYYY-MM-DD, 価格]。価格の無い観測は含めない */
export type PricePoint = [string, number];

/**
 * 作品ごとの価格の統計（price_stats。derive が公開対象の作品について毎回作り直す）。
 * low90 / high90 は直近 bargainWindowDays 日の窓を「次の行までその価格が続く」段階関数として見た最安と最高、
 * low90On はその最安になった日（窓の前から続いていれば窓の始点の日）、firstSeen は最初の観測日、points は直近 180 日の折れ線用の点（窓の前の持ち越し 1 点を先頭に含む）
 */
export type PriceStats = { contentId: string; low90: number; low90On: string; high90: number; firstSeen: string; points: PricePoint[] };


/** 似た作品 */
export type Similar = { contentId: string; similarId: string; score: number };

/** 価格帯（0: 〜500 円、1: 〜1,000 円、2: 〜2,000 円、3: 2,000 円超） */
export type PriceBand = 0 | 1 | 2 | 3;

/**
 * 探索UI用の軽量レコード（公開 JSON。D-1・C-6 で項目を最小化）。
 * 出演者・メーカー・シリーズ・ジャンルは index.json の names の添字。価格の実額・定価・レビュー件数と平均の実値・順位は含めない。
 */
export type WorkCardRecord = {
  id: string;
  t: string;              // 題名
  a: number[];            // 出演者（names.actress の添字）
  m: number | null;       // メーカー（names.maker の添字）
  s: number | null;       // シリーズ（names.series の添字）
  g: number[];            // ジャンル（names.genre の添字）
  d: string | null;       // 配信開始日（YYYY-MM-DD）
  v: number | null;       // 収録時間（分）
  sc: number;             // おすすめ度（0〜100 の整数。評価のベイズ平均・レビュー件数・新しさ・人気順を書き出し時に合成）
  rb: number | null;      // 評価の表示用（レビュー 5 件以上のときだけ 0.5 刻み。未満は null）
  pb: PriceBand | null;   // 価格帯（価格なしは null）
  sale: boolean;          // セール中
  sm: boolean;            // サンプル動画あり。UI では使っていない（2026-11-28 に動画の表示を廃止）。互換のため残す
  lb: DerivedLabel[];     // 派生ラベル
  img: string | null;     // カード画像（imageSmall）
  ob: boolean;            // 外部リンク先（アフィリエイトURLか公式URL）があるか。/go/ の有無と一致
};

/**
 * 出演者のプロフィール（ActressSearch 由来）。
 * 顔写真（imageURL）は規約上使わないため、型にも保存にも含めない。
 */
export type ActressProfile = {
  id: string;
  name: string;
  ruby: string | null;
  birthday: string | null;
  bloodType: string | null;
  hobby: string | null;
  prefectures: string | null;
  height: number | null;
  bust: number | null;
  waist: number | null;
  hip: number | null;
  cup: string | null;
  listUrl: string | null; // listURL の digital を優先し、無ければ他の値
  fetchedAt: string; // ISO 8601 日時
};
