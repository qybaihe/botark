package com.qybaihe.botark

import com.qybaihe.botark.model.CreateRoomRequest
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test

class UiTextTest {

    private fun ja(zh: String): String = UiText.tr(zh, isJapanese = true)
    private fun ko(zh: String): String = UiText.tr(zh, AppLanguage.KO)
    private fun en(zh: String): String = UiText.tr(zh, AppLanguage.EN)
    private fun tw(zh: String): String = UiText.tr(zh, AppLanguage.ZH_TW)

    @Test
    fun roomMemberCountRulesPreferSpecificPatternsOverGenericFallback() {
        // RoomsScreen.kt:477 — running room subtitle
        assertEquals("第 2/5 ラウンド · 3 名のメンバー", ja("第 2/5 轮 · 3 位成员"))
        // RoomsScreen.kt:479 — connected host subtitle
        assertEquals("MacBook Pro · 4 名のメンバー", ja("MacBook Pro · 4 位成员"))
        // RoomsScreen.kt:480 — offline room subtitle
        assertEquals("オフライン · 3 名のメンバー", ja("离线 · 3 位成员"))
        // RoomsScreen.kt:1209 — member picker label
        assertEquals(
            "2〜6 名のメンバーを選択",
            ja("选择 ${CreateRoomRequest.MIN_MEMBERS}–${CreateRoomRequest.MAX_MEMBERS} 位成员")
        )
        // BotArkViewModel.kt:173 — dynamic range validation + plain-map entry
        assertEquals("2〜4 名のメンバーを選択してください", ja("请选择 2–4 位成员"))
        assertEquals("2〜6名のメンバーを選択してください", ja("请选择 2–6 位成员"))
        // RoomsScreen.kt:362 — generic count fallback still applies
        assertEquals("3 名のメンバー", ja("3 位成员"))
    }

    @Test
    fun decisionInboxAndApprovalStringsTranslateToJapanese() {
        assertEquals("判断インボックス", ja("决策收件箱"))
        assertEquals("未処理の判断はありません", ja("暂无待处理决策"))
        assertEquals("すでに処理済みです", ja("已被处理"))
        assertEquals("期限切れです", ja("已过期"))
        assertEquals("たった今", ja("刚刚"))
        assertEquals("5 分前", ja("5 分钟前"))
        assertEquals("2 時間前", ja("2 小时前"))
        assertEquals("1 日前", ja("1 天前"))
        assertEquals("1回だけ許可", ja("允许一次"))
        assertEquals("今回のタスクでは許可", ja("本次任务允许"))
        assertEquals("常に許可", ja("始终允许"))
        assertEquals("常に拒否", ja("始终拒绝"))
        assertEquals("確認", ja("確認"))
        assertEquals("判断の送信に失敗（HTTP 500）", ja("决策提交失败（HTTP 500）"))
        assertEquals("処理済み · 1回だけ許可", ja("已处理 · 1回だけ許可"))
    }

    @Test
    fun nonJapaneseLocaleKeepsChineseSource() {
        assertEquals("离线 · 3 位成员", UiText.tr("离线 · 3 位成员", isJapanese = false))
        assertEquals("决策收件箱", UiText.tr("决策收件箱", isJapanese = false))
    }

    @Test
    fun roomMemberCountRulesTranslateToKorean() {
        assertEquals("턴 2/5 · 멤버 3명", ko("第 2/5 轮 · 3 位成员"))
        assertEquals("MacBook Pro · 멤버 4명", ko("MacBook Pro · 4 位成员"))
        assertEquals("오프라인 · 멤버 3명", ko("离线 · 3 位成员"))
        assertEquals(
            "멤버 ${CreateRoomRequest.MIN_MEMBERS}–${CreateRoomRequest.MAX_MEMBERS}명 선택",
            ko("选择 ${CreateRoomRequest.MIN_MEMBERS}–${CreateRoomRequest.MAX_MEMBERS} 位成员")
        )
        assertEquals("멤버 2–4명을 선택해 주세요", ko("请选择 2–4 位成员"))
        assertEquals("멤버 2–6명을 선택해 주세요", ko("请选择 2–6 位成员"))
        assertEquals("멤버 3명", ko("3 位成员"))
    }

    @Test
    fun decisionInboxAndApprovalStringsTranslateToKorean() {
        assertEquals("결정 보관함", ko("决策收件箱"))
        assertEquals("대기 중인 결정이 없어요", ko("暂无待处理决策"))
        assertEquals("이미 처리됨", ko("已被处理"))
        assertEquals("만료됨", ko("已过期"))
        assertEquals("방금", ko("刚刚"))
        assertEquals("5분 전", ko("5 分钟前"))
        assertEquals("2시간 전", ko("2 小时前"))
        assertEquals("1일 전", ko("1 天前"))
        assertEquals("한 번만 허용", ko("允许一次"))
        assertEquals("이 작업에 허용", ko("本次任务允许"))
        assertEquals("항상 허용", ko("始终允许"))
        assertEquals("항상 거부", ko("始终拒绝"))
        assertEquals("확인", ko("确认"))
        assertEquals("결정을 제출하지 못했어요(HTTP 500)", ko("决策提交失败（HTTP 500）"))
        assertEquals("처리됨 · 한 번만 허용", ko("已处理 · 한 번만 허용"))
        assertEquals("대화방", ko("协作群"))
        assertEquals("승인", ko("审批"))
        assertEquals("스캔하여 페어링", ko("扫码配对"))
    }

    @Test
    fun koreanAndJapaneseCoverTheSameSourceKeys() {
        val samples = listOf(
            "协作群", "审批", "同步", "对话", "关闭", "取消", "允许一次",
            "决策收件箱", "管理员调度", "扫码配对", "个人智能体", "离线只读"
        )
        for (zh in samples) {
            val japanese = ja(zh)
            val korean = ko(zh)
            assertEquals("Japanese should translate $zh", true, japanese != zh)
            assertEquals("Korean should translate $zh", true, korean != zh)
            assertEquals("Korean should not keep Japanese $zh", true, korean != japanese)
        }
    }

    @Test
    fun dsBotSecretCardStringsTranslateToJapaneseAndKorean() {
        assertEquals("すべての Bot", ja("所有 Bot"))
        assertEquals("모든 Bot", ko("所有 Bot"))
        assertEquals("Chief に NAS_PASSWORD の使用を許可しますか？", ja("允许 Chief 使用 NAS_PASSWORD？"))
        assertEquals("Chief이(가) NAS_PASSWORD을(를) 사용하도록 허용할까요?", ko("允许 Chief 使用 NAS_PASSWORD？"))
        assertEquals("Chief がキーを必要としています", ja("Chief 需要一个密钥"))
        assertEquals("Chief에 키가 필요해요", ko("Chief 需要一个密钥"))
        assertEquals("NAS_PASSWORD の値", ja("NAS_PASSWORD 的值"))
        assertEquals("NAS_PASSWORD 값", ko("NAS_PASSWORD 的值"))
        assertEquals("Chief のみ", ja("仅限 Chief"))
        assertEquals("Chief만", ko("仅限 Chief"))
        assertEquals("少なくとも 4 文字必要です。", ja("至少需要 4 个字符。"))
        assertEquals("최소 4자 이상이어야 해요.", ko("至少需要 4 个字符。"))
        assertEquals("1回だけ提供", ja("单次提供"))
        assertEquals("한 번만 제공", ko("单次提供"))
        assertEquals("ファイルに保存", ja("保存到文件"))
        assertEquals("파일에 저장", ko("保存到文件"))
        val fallbackNotice = "请在电脑端 BotArk 或 DS Bot 客户端中安全填写；密钥不会作为聊天消息发送。"
        val readOnlyNotice = "DS Bot 当前为只读模式，请在 DS Bot 原生客户端中处理此卡片。"
        assertTrue(ja(fallbackNotice) != fallbackNotice)
        assertTrue(ko(fallbackNotice) != fallbackNotice)
        assertTrue(ja(fallbackNotice) != ko(fallbackNotice))
        assertTrue(ja(readOnlyNotice) != readOnlyNotice)
        assertTrue(ko(readOnlyNotice) != readOnlyNotice)
        assertTrue(ja(readOnlyNotice) != ko(readOnlyNotice))
    }

    @Test
    fun detectAppLanguageMapsChineseJapaneseKoreanAndDefaultsToEnglish() {
        assertEquals(AppLanguage.JA, detectAppLanguage(java.util.Locale.JAPAN))
        assertEquals(AppLanguage.JA, detectAppLanguage(java.util.Locale.forLanguageTag("ja-JP")))
        assertEquals(AppLanguage.KO, detectAppLanguage(java.util.Locale.KOREA))
        assertEquals(AppLanguage.KO, detectAppLanguage(java.util.Locale.forLanguageTag("ko-KR")))
        assertEquals(AppLanguage.EN, detectAppLanguage(java.util.Locale.US))
        assertEquals(AppLanguage.EN, detectAppLanguage(java.util.Locale.forLanguageTag("en-GB")))
        assertEquals(AppLanguage.EN, detectAppLanguage(java.util.Locale.FRANCE))
        assertEquals(AppLanguage.EN, detectAppLanguage(java.util.Locale.forLanguageTag("de-DE")))
    }

    @Test
    fun detectAppLanguageResolvesTraditionalChineseByScriptThenRegion() {
        // Explicit Hant script wins even with no region or a non-TW/HK/MO region.
        assertEquals(AppLanguage.ZH_TW, detectAppLanguage(java.util.Locale.forLanguageTag("zh-Hant")))
        assertEquals(AppLanguage.ZH_TW, detectAppLanguage(java.util.Locale.forLanguageTag("zh-Hant-TW")))
        assertEquals(AppLanguage.ZH_TW, detectAppLanguage(java.util.Locale.forLanguageTag("zh-Hant-HK")))
        assertEquals(AppLanguage.ZH_TW, detectAppLanguage(java.util.Locale.forLanguageTag("zh-Hant-MO")))
        assertEquals(AppLanguage.ZH_TW, detectAppLanguage(java.util.Locale.forLanguageTag("zh-Hant-US")))
        // TW/HK/MO without a script subtag (Android reports empty getScript()).
        assertEquals(AppLanguage.ZH_TW, detectAppLanguage(java.util.Locale.TRADITIONAL_CHINESE))
        assertEquals(AppLanguage.ZH_TW, detectAppLanguage(java.util.Locale.forLanguageTag("zh-TW")))
        assertEquals(AppLanguage.ZH_TW, detectAppLanguage(java.util.Locale.forLanguageTag("zh-HK")))
        assertEquals(AppLanguage.ZH_TW, detectAppLanguage(java.util.Locale.forLanguageTag("zh-MO")))
        // Explicit Hans script beats a Traditional-script region.
        assertEquals(AppLanguage.ZH, detectAppLanguage(java.util.Locale.forLanguageTag("zh-Hans")))
        assertEquals(AppLanguage.ZH, detectAppLanguage(java.util.Locale.forLanguageTag("zh-Hans-CN")))
        assertEquals(AppLanguage.ZH, detectAppLanguage(java.util.Locale.forLanguageTag("zh-Hans-TW")))
        assertEquals(AppLanguage.ZH, detectAppLanguage(java.util.Locale.forLanguageTag("zh-Hans-HK")))
        // Other Chinese regions and bare zh stay Simplified.
        assertEquals(AppLanguage.ZH, detectAppLanguage(java.util.Locale.SIMPLIFIED_CHINESE))
        assertEquals(AppLanguage.ZH, detectAppLanguage(java.util.Locale.forLanguageTag("zh-CN")))
        assertEquals(AppLanguage.ZH, detectAppLanguage(java.util.Locale.forLanguageTag("zh-SG")))
        assertEquals(AppLanguage.ZH, detectAppLanguage(java.util.Locale.forLanguageTag("zh-MY")))
        assertEquals(AppLanguage.ZH, detectAppLanguage(java.util.Locale.forLanguageTag("zh-US")))
        assertEquals(AppLanguage.ZH, detectAppLanguage(java.util.Locale.forLanguageTag("zh")))
    }

    @Test
    fun taiwanLocaleUsesTraditionalCopy() {
        val language = detectAppLanguage(java.util.Locale.forLanguageTag("zh-TW"))
        assertEquals("個人 AI Agent", UiText.tr("个人智能体", language))
        assertEquals("協調員", tw("管理员"))
        assertEquals("協調員調度", tw("管理员调度"))
        assertEquals("離線檔案", tw("离线文件"))
        assertEquals("最近訊息數", tw("最近消息窗口"))
        assertEquals("3 項待核准", UiText.tr("3 审批", language))
        assertEquals(
            "不支援的同步封裝檔格式：botark-sync-v2",
            UiText.tr("不支持的同步包格式：botark-sync-v2", language)
        )
    }

    @Test
    fun traditionalChineseDynamicRulesPreserveMultipleCapturesAndEscapedPeriods() {
        assertEquals("第 2/5 輪 · 3 位成員", tw("第 2/5 轮 · 3 位成员"))
        assertEquals("傳送訊息給 Orca...", tw("给 Orca 发消息..."))
        assertEquals(
            "@Orca：已送達，但沒有回覆（連線逾時），待回覆：@Qwen",
            tw("@Orca：已送达，但没有回复（連線逾時），待回复：@Qwen")
        )
    }

    @Test
    fun traditionalChinesePolishedCopyUsesConsistentTaiwanWording() {
        // RoomsScreen.kt:780 — empty-room subtitle in coordinator mode
        assertEquals(
            "傳送任務目標，開始多個 AI Agent 的協作。",
            tw("发送任务目标，开始多智能体协作。")
        )
        // RoomsScreen.kt:1001 — member strip header
        assertEquals("成員（點按以 @ 提及）", tw("成员（点击 @ 提及）"))
        // RoomsScreen.kt:222 / :312 / :1623 — matches 创建协作群 (:1045)
        assertEquals("建立協作群組", tw("新建协作群"))
        assertEquals(tw("创建协作群"), tw("新建协作群"))
        // RoomsScreen.kt:1682 — empty eligible-member notice
        assertEquals(
            "目前沒有可用成員，請先在電腦端 BotArk 連線至至少兩個 AI Agent（Today Bot 尚不支援協作群組聊天）。",
            tw("暂无可用成员，请先在电脑端 BotArk 连接至少两个智能体（Today Bot 暂不支持协作群聊）。")
        )
        // SyncSettingsScreen.kt:438 / :485 / :490 — wipe local sync cache & keys flow
        assertEquals("清除本機快取與金鑰", tw("清空本机缓存与密钥"))
        assertEquals("要清除本機的同步快取與金鑰嗎？", tw("清空本机同步缓存与密钥？"))
        assertEquals("清除", tw("清空"))
        // BotListScreen.kt:480 — standalone mode footer
        assertEquals("獨立直接連線 · 隔離工作階段 · 零伺服器", tw("独立直连 · 隔离会话 · 零服务器"))
        // StandaloneWebScreen.kt:321 — WebView main-frame load failure fallback
        assertEquals("網路連線異常，請檢查網路或代理伺服器設定", tw("网络连接异常，请检查网络或代理设置"))
        // ChatScreen.kt:1050 / :1055 — oversize video attachment error
        assertEquals("影片超過 8MB 上限，請修剪後再傳送", tw("视频超过 8MB 限制，请裁剪后再发"))
        // BotArkViewModel.kt:868 / :874 and LiveRunsSection.kt:153 — Live Runs stop flow
        assertEquals("這次執行已結束", tw("该运行已结束"))
        assertEquals("要停止這次執行嗎？", tw("停止此运行？"))
    }

    @Test
    fun traditionalChineseSecretFileAndPermanentAuthorizationCopyArePrecise() {
        assertEquals(
            "將儲存至私人暫存檔案，並於 24 小時後自動刪除。DS Bot 只能取得檔案路徑。",
            tw("保存到 24 小时后自动删除的私有临时文件。DS Bot 只能拿到文件路径。")
        )
        assertEquals("一律允許", tw("始终"))
        assertEquals("一律允許", tw("始终允许"))
    }

    @Test
    fun traditionalChineseApprovalLabelsUseContextAppropriateNounsAndVerbs() {
        // Approval tab/header and the generic approve option; permission buttons use 允許.
        assertEquals("核准", tw("审批"))
        assertEquals("核准", tw("批准"))
        assertEquals("允許", tw("允许"))
        assertEquals("一律允許", tw("始终"))
    }

    @Test
    fun traditionalChineseTaiwanTermsUseNaturalWording() {
        assertEquals(
            "附件在重新啟動後已不在記憶體中，請重新加入附件後再傳送",
            tw("附件在重启后已不在内存中，请重新添加后再发送")
        )
        assertEquals("請先連線至該 Bot，再加入群組聊天", tw("请先连接该 Bot 再加入群聊"))
        assertEquals("正在協調…", tw("正在协调…"))
    }

    @Test
    fun traditionalChineseRulesReferenceEveryCaptureGroup() {
        for ((pattern, replacement) in UiText.traditionalChineseRules) {
            val groupCount = pattern.toPattern().matcher("").groupCount()
            val expected = if (groupCount == 0) emptySet() else (1..groupCount).toSet()
            val actual = replacement.indices
                .filter { index -> replacement[index] == '$' && index + 1 < replacement.length && replacement[index + 1].isDigit() }
                .map { index -> replacement[index + 1].digitToInt() }
                .toSet()
            assertEquals("Capture references drifted for ${pattern.pattern}", expected, actual)
        }
    }

    // The caller still runs content through tr(); strings matching existing keys or rules may translate.
    @Test
    fun unmatchedTraditionalChineseTextFallsBackAndExistingLocalesRemainCompatible() {
        val userText = "這是使用者輸入：个人智能体"
        assertEquals(userText, tw(userText))
        assertEquals("个人智能体", UiText.tr("个人智能体", AppLanguage.ZH))
        assertEquals("Personal Agents", en("个人智能体"))
        assertEquals("パーソナルエージェント", ja("个人智能体"))
        assertEquals("개인 에이전트", ko("个人智能体"))
    }

    @Test
    fun englishRendersEnglishCopyInsteadOfChineseFallback() {
        assertEquals("Offline · 3 members", en("离线 · 3 位成员"))
        assertEquals("Decision Inbox", en("决策收件箱"))
        assertEquals("Rooms", en("协作群"))
        assertEquals("Approvals", en("审批"))
        assertEquals("Allow once", en("允许一次"))
        assertEquals("Approve", en("批准"))
        assertEquals("Turn 2/5 · 3 members", en("第 2/5 轮 · 3 位成员"))
        assertEquals("Couldn't submit decision (HTTP 500)", en("决策提交失败（HTTP 500）"))
        assertEquals("5m ago", en("5 分钟前"))
    }

    @Test
    fun allLocalesShareIdenticalPlainKeysAndRegexRules() {
        val enKeys = UiText.englishPlain.keys
        val jaKeys = UiText.plain.keys
        val koKeys = UiText.koreanPlain.keys
        val twKeys = UiText.traditionalChinesePlain.keys
        assertEquals("JA plain keys drifted from EN", enKeys, jaKeys)
        assertEquals("KO plain keys drifted from EN", enKeys, koKeys)
        assertEquals("ZH_TW plain keys drifted from EN", enKeys, twKeys)
        assertTrue(UiText.traditionalChinesePlain.values.all { it.isNotBlank() })

        val enPatterns = UiText.englishRules.map { it.first.pattern }
        val jaPatterns = UiText.rules.map { it.first.pattern }
        val koPatterns = UiText.koreanRules.map { it.first.pattern }
        val twPatterns = UiText.traditionalChineseRules.map { it.first.pattern }
        assertEquals("JA regex rules drifted from EN", enPatterns, jaPatterns)
        assertEquals("KO regex rules drifted from EN", enPatterns, koPatterns)
        assertEquals("ZH_TW regex rules drifted from EN", enPatterns, twPatterns)
    }

    @Test
    fun newParityStringsTranslateToEnglishJapaneseAndKorean() {
        val plainSamples = listOf(
            "批准", "更新", "权限", "查看代码预览", "收起代码预览", "摘要",
            "分支自原协作群", "原协作群已不在列表中", "发送结论到主群", "发送结论到主群失败",
            "已发送到主群", "引用", "群记忆", "提示词预算", "关键决策", "产出物",
            "备注", "预设", "最大字符数", "记忆上限", "最近消息窗口", "单条消息上限",
            "紧凑", "默认", "自定义", "消息与审批", "只读"
        )
        for (zh in plainSamples) {
            val e = en(zh)
            val j = ja(zh)
            val k = ko(zh)
            assertTrue("EN should translate $zh", e != zh)
            assertTrue("JA should translate $zh", j != zh)
            assertTrue("KO should translate $zh", k != zh)
            assertTrue("KO should not equal JA for $zh", k != j)
        }
        assertEquals("Branched from Launch", en("分支自 Launch"))
        assertEquals("Launch から分岐", ja("分支自 Launch"))
        assertEquals("Launch에서 분기됨", ko("分支自 Launch"))
        assertEquals("From Claude Desktop", en("来自 Claude Desktop"))
        assertEquals("Claude Desktop から", ja("来自 Claude Desktop"))
        assertEquals("Claude Desktop에서", ko("来自 Claude Desktop"))
        assertEquals("Qwen needs your decision", en("Qwen 需要你的决策"))
        assertEquals("Qwen が判断を求めています", ja("Qwen 需要你的决策"))
        assertEquals("Qwen에 결정이 필요해요", ko("Qwen 需要你的决策"))
        assertEquals("12 messages folded", en("已折叠 12 条消息"))
        assertEquals("References (3)", en("引用（3）"))
        assertEquals("参照（3）", ja("引用（3）"))
        assertEquals("참조 (3)", ko("引用（3）"))
    }

    @Test
    fun roomEligibilityStringsNameTodayInsteadOfOrcaAcrossLocales() {
        val emptyMembers = "暂无可用成员，请先在电脑端 BotArk 连接至少两个智能体（Today Bot 暂不支持协作群聊）。"
        val todayRejected = "Today Bot 暂不支持加入协作群聊"

        assertEquals(
            "No eligible members. Connect at least two agents in BotArk on your desktop first (Today bots can't join collaboration rooms yet).",
            en(emptyMembers)
        )
        assertEquals(
            "利用可能なメンバーがいません。先に PC 側 BotArk で2つ以上のエージェントを接続してください（Today Bot は協働グループチャットにまだ対応していません）。",
            ja(emptyMembers)
        )
        assertEquals(
            "사용할 수 있는 멤버가 없어요. 먼저 데스크톱 BotArk에서 Bot을 두 개 이상 연결해 주세요(Today Bot은 아직 협업 대화방에 참여할 수 없어요).",
            ko(emptyMembers)
        )

        assertEquals("Today bots aren't supported in collaboration rooms yet", en(todayRejected))
        assertEquals("Today Bot は協働グループチャットにまだ対応していません", ja(todayRejected))
        assertEquals("Today Bot은 아직 협업 대화방에 참여할 수 없어요", ko(todayRejected))

        for (zh in listOf(emptyMembers, todayRejected)) {
            for (localized in listOf(en(zh), ja(zh), ko(zh))) {
                assertTrue("Should name Today: $localized", localized.contains("Today"))
                assertTrue("Should not exclude Orca: $localized", !localized.contains("Orca"))
            }
        }
    }

    @Test
    fun chineseLocaleKeepsSourceCopy() {
        assertEquals("离线 · 3 位成员", UiText.tr("离线 · 3 位成员", AppLanguage.ZH))
        assertEquals("决策收件箱", UiText.tr("决策收件箱", AppLanguage.ZH))
        assertEquals("发送结论到主群", UiText.tr("发送结论到主群", AppLanguage.ZH))
    }

    @Test
    fun p1ParityStringsTranslateToEnglishJapaneseAndKorean() {
        val plainSamples = listOf(
            "该运行已结束", "停止运行失败", "导出对话", "导出对话失败", "导出对话需要连接电脑端",
            "无法打开系统分享面板", "导出 Markdown…", "导出 JSON…", "复制为 Markdown",
            "已复制 Markdown", "已复制 Markdown（内容已截断）", "内容较长，已截断导出",
            "实时运行", "停止此运行？", "已卡住", "目标已移除",
            "回复中", "等待工具", "等待审批", "重试中", "插入"
        )
        for (zh in plainSamples) {
            val e = en(zh)
            val j = ja(zh)
            val k = ko(zh)
            assertTrue("EN should translate $zh", e != zh)
            assertTrue("JA should translate $zh", j != zh)
            assertTrue("KO should translate $zh", k != zh)
            assertTrue("KO should not equal JA for $zh", k != j)
        }
        assertEquals("Live Runs", en("实时运行"))
        assertEquals("実行中のラン", ja("实时运行"))
        assertEquals("실시간 실행", ko("实时运行"))
        assertEquals("Stuck", en("已卡住"))
        assertEquals("停滞中", ja("已卡住"))
        assertEquals("멈춤", ko("已卡住"))
        assertEquals("Export Markdown…", en("导出 Markdown…"))
        assertEquals("Markdown をエクスポート…", ja("导出 Markdown…"))
        assertEquals("Markdown으로 보내기…", ko("导出 Markdown…"))
        assertEquals("Couldn't stop the run (HTTP 500)", en("停止运行失败（HTTP 500）"))
        assertEquals("実行の停止に失敗（HTTP 500）", ja("停止运行失败（HTTP 500）"))
        assertEquals("실행을 중지하지 못했어요(HTTP 500)", ko("停止运行失败（HTTP 500）"))
        assertEquals("Couldn't load prompt templates (HTTP 404)", en("获取提示词模板失败（HTTP 404）"))
        assertEquals("プロンプトテンプレートの取得に失敗（HTTP 404）", ja("获取提示词模板失败（HTTP 404）"))
        assertEquals("프롬프트 템플릿을 불러오지 못했어요(HTTP 404)", ko("获取提示词模板失败（HTTP 404）"))
        assertEquals("Couldn't export transcript (HTTP 500)", en("导出对话失败（HTTP 500）"))
        assertEquals("会話のエクスポートに失敗（HTTP 500）", ja("导出对话失败（HTTP 500）"))
        assertEquals("대화 보내기에 실패했어요(HTTP 500)", ko("导出对话失败（HTTP 500）"))
    }
}
