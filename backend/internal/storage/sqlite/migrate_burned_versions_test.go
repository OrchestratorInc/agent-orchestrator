package sqlite

import (
	"reflect"
	"strings"
	"testing"
	"time"

	"github.com/pressly/goose/v3"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	sqlitestore "github.com/aoagents/agent-orchestrator/backend/internal/storage/sqlite/store"
)

// shippedMigrations freezes every migration version that has shipped in a
// release, mapped to its exact filename. Once a version number is recorded in
// a user's goose_db_version, any later file reusing that number is silently
// skipped and surfaces as an opaque 500 from a generated query (issue #3475:
// a burned version 40 skipped 0040_add_session_diff_base.sql and killed the
// session list). Renaming, renumbering, or deleting a shipped migration
// produces exactly that class of failure, so this list is append-only.
var shippedMigrations = map[int64]string{
	1:   "0001_init.sql",
	2:   "0002_remove_activity_source.sql",
	3:   "0003_add_session_display_name.sql",
	4:   "0004_scm_observer_schema.sql",
	5:   "0005_pr_last_nudge_signature.sql",
	6:   "0006_pr_session_changed_cdc.sql",
	7:   "0007_allow_implemented_harnesses.sql",
	8:   "0008_add_project_config.sql",
	9:   "0009_workspace_projects.sql",
	10:  "0010_add_first_signal_at.sql",
	11:  "0011_notifications.sql",
	12:  "0012_add_review_tables.sql",
	13:  "0013_review_run_unique_sha.sql",
	14:  "0014_review_run_retry_failed.sql",
	15:  "0015_telemetry_events.sql",
	16:  "0016_review_run_github_review_id.sql",
	17:  "0017_add_session_preview_url.sql",
	18:  "0018_review_run_delivered_at.sql",
	19:  "0019_add_session_preview_revision.sql",
	20:  "0020_review_run_unique_pr_sha.sql",
	21:  "0021_pr_reviews.sql",
	23:  "0023_review_run_retry_cancelled.sql",
	24:  "0024_session_rename_cdc.sql",
	25:  "0025_worker_idle_outbox.sql",
	26:  "0026_allow_fake_harness.sql",
	27:  "0027_shell_terminals.sql",
	28:  "0028_allow_scratch_projects.sql",
	29:  "0029_pr_reviews_body.sql",
	30:  "0030_session_cleanup_facts.sql",
	31:  "0031_notification_history_pagination.sql",
	32:  "0032_pr_state_changed_at.sql",
	33:  "0033_add_session_runtime_launch_id.sql",
	34:  "0034_add_session_workspace_repo_path.sql",
	35:  "0035_add_session_terminate_on_pr_merge.sql",
	36:  "0036_add_shell_terminal_session_id.sql",
	37:  "0037_drop_worker_idle_outbox.sql",
	38:  "0038_orchestrator_reengagement.sql",
	39:  "0039_drop_orchestrator_reengagement.sql",
	40:  "0040_add_session_diff_base.sql",
	41:  "0041_notification_resolution.sql",
	42:  "0042_review_run_unique_per_harness.sql",
	43:  "0043_add_session_pinned.sql",
	44:  "0044_backfill_review_run_batch_id.sql",
	47:  "0047_agent_model_catalog.sql",
	48:  "0048_review_agent_session_id.sql",
	49:  "0049_review_per_harness.sql",
	52:  "0052_model_usage.sql",
	53:  "0053_allow_muse_harness.sql",
	54:  "0054_allow_kimchi_harness.sql",
	66:  "0066_chat_session_mode.sql",
	67:  "0067_app_settings.sql",
	68:  "0068_conversation_turn_settings.sql",
	69:  "0069_conversation_compaction.sql",
	70:  "0070_command_output_and_diffs.sql",
	71:  "0071_conversation_usage.sql",
	72:  "0072_conversation_history_ops.sql",
	73:  "0073_conversation_provider_state.sql",
	74:  "0074_activity_kinds_mcp_and_auto_review.sql",
	75:  "0075_conversation_user_input.sql",
	76:  "0076_conversation_delivery_content_and_cost.sql",
	77:  "0077_cancelled_conversation_activities.sql",
	78:  "0078_session_interface_transitions.sql",
	79:  "0079_session_interface_transition_delivery.sql",
	80:  "0080_review_per_harness.sql",
	81:  "0081_browser_capability_verifier.sql",
	82:  "0082_allow_prime_agent_harness.sql",
	83:  "0083_reconcile_kimchi_prime_agent_harnesses.sql",
	84:  "0084_add_session_auto_inject_review.sql",
	85:  "0085_agent_switching.sql",
	86:  "0086_workspace_repo_default_branch.sql",
	87:  "0087_conversation_branches.sql",
	88:  "0088_add_auto_inject_ci_toggle.sql",
	89:  "0089_conversation_turn_promotion.sql",
	90:  "0090_workspace_git_status.sql",
	91:  "0091_session_auto_review.sql",
	92:  "0092_pr_reviews_target_sha.sql",
	93:  "0093_review_run_trigger_source.sql",
	94:  "0094_agent_switch_recovery.sql",
	95:  "0095_allow_omp_harness.sql",
	96:  "0096_session_worktree_base_ref.sql",
	97:  "0097_pr_provider_identity.sql",
	98:  "0098_session_native_identity_generation.sql",
	99:  "0099_interface_transition_notice_acknowledgement.sql",
	100: "0100_session_model.sql",
	101: "0101_conversation_provider_ownership_epochs.sql",
	102: "0102_canonical_usage.sql",
	103: "0103_review_run_cdc.sql",
	104: "0104_agent_inventory_cache.sql",
	105: "0105_default_session_mode_chat.sql",
	106: "0106_pr_comment_review_id.sql",
	107: "0107_recovered_conversation_turns.sql",
	108: "0108_conversation_retry_source.sql",
	109: "0109_session_latest_user_prompt_at.sql",
	110: "0110_approximate_conversation_branches.sql",
	111: "0111_pr_auto_inject_ci_cdc.sql",
	112: "0112_app_settings_cloud_offering.sql",
	113: "0113_usage_cost_estimation.sql",
	114: "0114_usage_cost_candidate_canonical_index.sql",
	115: "0115_usage_measurement_and_provider_usage.sql",
	116: "0116_usage_billing_provider_source.sql",
	117: "0117_allow_kimi_usage.sql",
	118: "0118_cancelled_conversation_turns.sql",
	119: "0119_finalize_completed_conversation_plans.sql",
	120: "0120_normalize_activity_last_at.sql",
	121: "0121_session_reviewer_agent_config.sql",
	122: "0122_drop_agent_inventory_cache.sql",
	123: "0123_agent_install_jobs.sql",
	124: "0124_codex_account_management.sql",
	125: "0125_agent_switch_failure_observability.sql",
	126: "0126_canonical_repository_identity.sql",
	127: "0127_session_permissions.sql",
	128: "0128_pr_author_avatar_url.sql",
	129: "0129_change_log_retention_index.sql",
	130: "0130_pr_review_partial.sql",
	131: "0131_repair_intermediate_pr_review_certainty.sql",
	132: "0132_conversation_opencode_mode.sql",
	133: "0133_shell_terminal_lifetime.sql",
	134: "0134_review_activity_state.sql",
	135: "0135_review_launch_id.sql",
	136: "0136_conversation_queued_edit_delivery.sql",
	137: "0137_conversation_edit_delivery.sql",
	138: "0138_conversation_edit_dispatch_boundary.sql",
	139: "0139_conversation_steer_delivery.sql",
	140: "0140_standalone_sessions.sql",
	141: "0141_conversation_checkpoint_provenance.sql",
	142: "0142_conversation_checkpoint_unsettled.sql",
	143: "0143_conversation_checkpoint_turn.sql",
	144: "0144_session_revision.sql",
	145: "0145_native_checkpoint_evidence.sql",
	146: "0146_codex_account_management_simplification.sql",
	147: "0147_native_history_provenance.sql",
	148: "0148_notification_dismissal.sql",
	149: "0149_reviewer_chat_conversations.sql",
	150: "0150_agent_model_catalog_cache_state.sql",
	151: "0151_global_agent_model_catalog_cdc.sql",
	152: "0152_session_effort.sql",
	153: "0153_reports.sql",
	154: "0154_report_delivery.sql",
	155: "0155_allow_unreal_agent_harness.sql",
	156: "0156_session_provisioning.sql",
	157: "0157_task_preparations.sql",
	158: "0158_prepared_worktree_creation_sha.sql",
	159: "0159_pr_discussion_comment_count.sql",
	160: "0160_pr_discussion_commenters.sql",
	161: "0161_automations.sql",
	162: "0162_drop_pr_discussion_columns.sql",
	163: "0163_allow_fx_harness.sql",
	164: "0164_allow_gemini_harness.sql",
	165: "0165_allow_mimo_code_harness.sql",
	166: "0166_allow_deepseek_harness.sql",
	167: "0167_allow_opencode_v2_harness.sql",
	168: "0168_cues.sql",
	169: "0169_reported_pr_cdc.sql",
	170: "0170_review_result_notifications.sql",
	171: "0171_shell_preview_capability.sql",
	172: "0172_client_task_requests.sql",
	173: "0173_chat_client_payload_hash.sql",
	174: "0174_conversation_account_cdc.sql",
	175: "0175_codex_subagent_activity.sql",
	176: "0176_claude_subagent_activity.sql",
	177: "0177_review_run_rerun_same_head.sql",
	178: "0178_archive_reviewers.sql",
	179: "0179_conversation_message_sender.sql",
	180: "0180_session_provision_steps.sql",
	181: "0181_session_artifacts.sql",
	185: "0185_worktree_startup_cues.sql",
	186: "0186_remove_cue_description.sql",
	187: "0187_remove_cue_startup_options.sql",
	// 188 removes the obsolete cue worktree-startup schema; project setup now
	// owns automatic workspace initialization.
	188: "0188_remove_worktree_startup_cues.sql",
	189: "0189_session_interaction.sql",
	190: "0190_session_hibernation.sql",
	191: "0191_session_branch_state.sql",
	192: "0192_allow_openhands_harness.sql",
	193: "0193_allow_codewhale_harness.sql",
	194: "0194_allow_command_code_harness.sql",
	195: "0195_session_requested_output.sql",
	196: "0196_session_artifact_versions.sql",
	197: "0197_detach_split_orchestrator_conversations.sql",
	198: "0198_harness_defaults.sql",
	199: "0199_conversation_message_continuation.sql",
	200: "0200_session_artifact_version_source.sql",
	202: "0202_allow_memcode_harness.sql",
	// 0203 was an unmerged Hermes candidate; retain its reservation.
	206: "0206_awake.sql",
	210: "0210_agent_accounts.sql",
	211: "0211_account_transitions.sql",
	212: "0212_session_runtime_released.sql",
	213: "0213_session_stale_binary.sql",
	214: "0214_app_settings_version_refresh.sql",
	215: "0215_session_harness_releases.sql",

	20261019142324385: "20261019142324385_allow_hermes_harness.sql",
	20261019220421171: "20261019220421171_usage_limit_auto_resume.sql",
	20261019220421514: "20261019220421514_usage_limit_reset_cdc.sql",
	20261020090353460: "20261020090353460_allow_ao_action_activity.sql",
	20261020131539535: "20261020131539535_provider_switching.sql",
	20261021051727800: "20261021051727800_conversation_batch_members.sql",
	20261021142844923: "20261021142844923_index_conversation_activity_provider_item_lookup.sql",
	20261021230230412: "20261021230230412_provider_events_session_index.sql",
	20261022054735000: "20261022054735000_device_model_catalogs.sql",
	20261022081903875: "20261022081903875_review_run_worker_notice.sql",
	20261022084559932: "20261022084559932_review_run_worker_notice_attempts.sql",
	20261022144835405: "20261022144835405_provider_events_turn_completed_index.sql",
	20261022172135175: "20261022172135175_session_branch_naming.sql",
	20261023055441558: "20261023055441558_automation_model_settings.sql",
	20261023123504180: "20261023123504180_app_settings_computer_use.sql",
	20261024194546592: "20261024194546592_conversation_messages_search.sql",
	20261026083409462: "20261026083409462_deepseek_chat_failure_code.sql",
	20261026185532680: "20261026185532680_usage_telemetry_measurements.sql",
	20261028124744441: "20261028124744441_telemetry_incremental_vacuum.sql",
	20261028224250364: "20261028224250364_usage_event_service_tier.sql",
	20261028233910979: "20261028233910979_agent_limit_readings.sql",
	20261029072736970: "20261029072736970_session_telemetry.sql",
	20261029191416441: "20261029191416441_session_num_floors.sql",
	20261030044053264: "20261030044053264_usage_telemetry_details.sql",
	20261030120740000: "20261030120740000_deleted_session_account_usage.sql",
	20261030141527623: "20261030141527623_session_end_telemetry_claim.sql",
	20261030182857119: "20261030182857119_session_cleanup_report_only.sql",
	20261030182857237: "20261030182857237_session_retention.sql",
	20261030182857344: "20261030182857344_session_delete_cdc.sql",
	20261030230920365: "20261030230920365_chat_account_handoff.sql",
	20261030234657125: "20261030234657125_app_settings_limit_history.sql",
	20261031021251693: "20261031021251693_session_interface_transitions_degraded_kind.sql",
	20261031173315209: "20261031173315209_usage_event_provider_message_id.sql",
	20261031173316629: "20261031173316629_usage_long_context_reprice.sql",
	20261101055144579: "20261101055144579_conversation_message_authored_by_user.sql",
	20261101145613011: "20261101145613011_repository_renames.sql",
	20261101192928401: "20261101192928401_add_shell_terminal_command_owner.sql",
	20261102100313400: "20261102100313400_lifetime_session_count.sql",
	20261102133300897: "20261102133300897_session_delete_cascade_indexes.sql",
	20261102164353715: "20261102164353715_automation_template_metadata.sql",
	20261103000000000: "20261103000000000_session_import.sql",
	20261103030401452: "20261103030401452_open_usage_source_kinds.sql",
	20261103094403671: "20261103094403671_backfill_spanning_plan_copies.sql",
	20261105105237146: "20261105105237146_usage_repricing.sql",
	20261107181854835: "20261107181854835_session_delete_child_indexes.sql",
	20261109072438921: "20261109072438921_terminal_titles.sql",
	20261109120000000: "20261109120000000_conversation_turn_batch_delivery.sql",
	20261110081433531: "20261110081433531_commit_attribution.sql",
	20261110172911382: "20261110172911382_conversation_turn_artifacts.sql",
	20261111020206870: "20261111020206870_shell_terminal_ended.sql",
	20261116231134450: "20261116231134450_shell_terminal_agent_conversation.sql",
	20261119061500000: "20261119061500000_review_requester.sql",
	20261109094334974: "20261109094334974_session_artifacts.sql",
	20261028180000000: "20261028180000000_pr_details.sql",
	20261101102149555: "20261101102149555_pr_details_conversation.sql",
	20261109153109361: "20261109153109361_session_forks.sql",
	20261111145612313: "20261111145612313_pr_details_provider_updated_at.sql",
	20261113111818788: "20261113111818788_clear_switched_model_reroutes.sql",
	20261113173435236: "20261113173435236_session_search.sql",
	20261114072016988: "20261114072016988_drop_session_account_pins.sql",
	20261114182101000: "20261114182101000_session_accepted_delivery.sql",
	20261115050423095: "20261115050423095_allow_stakpak_harness.sql",
	20261115071147951: "20261115071147951_allow_docker_agent_harness.sql",
	20261115072651599: "20261115072651599_allow_minimax_code_harness.sql",
	20261115072835107: "20261115072835107_review_run_state_machine.sql",
	20261116063923032: "20261116063923032_index_pr_source_branch.sql",
	20261116070040471: "20261116070040471_kept_artifacts.sql",
	20261116101450009: "20261116101450009_report_delivery_terminal_state.sql",
	20261116113334512: "20261116113334512_pr_head_stack_facts.sql",
	20261116125847855: "20261116125847855_allow_open_interpreter_harness.sql",
	20261116173035000: "20261116173035000_agent_account_api_keys.sql",
	20261116173733857: "20261116173733857_timestamp_repair_progress.sql",
	20261117090000000: "20261117090000000_allow_tau_harness.sql",
	20261118180603285: "20261118180603285_report_unacknowledged_attempts.sql",
	20261119090000000: "20261119090000000_allow_mastra_code_harness.sql",
	20261119200201916: "20261119200201916_session_pr_footer_choice.sql",
	20261121120000000: "20261121120000000_pr_merge_queue.sql",
	20261107222615402: "20261107222615402_session_transfers.sql",
	20261123085539604: "20261123085539604_conversation_queue_hold.sql",
	20261123090620327: "20261123090620327_automation_scratchpad_project.sql",
	20261123180000000: "20261123180000000_browser_approval_notifications.sql",
	20261124173817272: "20261124173817272_review_run_github_review_id_index.sql",
	20261124180709139: "20261124180709139_review_reviewer_handle_index.sql",
	20261124180938781: "20261124180938781_review_chat_active_index.sql",
	20261125055918805: "20261125055918805_agent_account_color.sql",
	20261125084210509: "20261125084210509_skill_sharing.sql",
	20261126154409684: "20261126154409684_session_role_agent.sql",
	20261126171748993: "20261126171748993_add_session_moved_to.sql",
	20261126171749183: "20261126171749183_add_session_move_conversation_placed.sql",
	20261126171749354: "20261126171749354_add_session_move_started.sql",
	20261126224834572: "20261126224834572_automation_call_trigger.sql",
	20261127085740884: "20261127085740884_session_version_moves.sql",
	20261127183058106: "20261127183058106_repair_open_usage_harness_checks.sql",
	20261127190513090: "20261127190513090_device_agent_account_identity.sql",
	20261128055914527: "20261128055914527_lifetime_work_session_count.sql",
	20261128072745042: "20261128072745042_conversation_turn_lineage_indexes.sql",
	20261128100000000: "20261128100000000_chat_attachment_leases.sql",
	20261128110000000: "20261128110000000_agent_limit_reading_org.sql",
	20261128170539000: "20261128170539000_pr_review_thread_side.sql",
	20261129095254135: "20261129095254135_session_provision_error_id.sql",
	20261130123509238: "20261130123509238_allow_agy_limit_readings.sql",
	20261130152106684: "20261130152106684_bots_schema_vocabulary.sql",
	20261130152106924: "20261130152106924_bots.sql",
	20261201073627152: "20261201073627152_bots_experience.sql",
	20261201214435151: "20261201214435151_add_query_and_fk_indexes.sql",
	20261202090404360: "20261202090404360_pr_detail_cdc.sql",
	20261202150000000: "20261202150000000_agent_accounts_agy.sql",
	20261203143023430: "20261203143023430_drop_session_provision_error_id.sql",
	20261203170000000: "20261203170000000_canvas.sql",
	20261204100000000: "20261204100000000_session_bot_repos.sql",
	20261204100002889: "20261204100002889_drop_bot_objective.sql",
	20261204194542788: "20261204194542788_automation_continue_session.sql",
	20261204164523378: "20261204164523378_remove_cues.sql",
	20261204194446022: "20261204194446022_automation_prompt_any_length.sql",
	20261205090000000: "20261205090000000_session_state_rollup.sql",
	20261205071720950: "20261205071720950_turn_released_after_sequence.sql",
	20261205125655954: "20261205125655954_automation_run_manual.sql",
	20261205130000000: "20261205130000000_usage_browser_tool_switch.sql",
	20261206130229175: "20261206130229175_sessions_cdc_preserved_updated_at.sql",
	20261208094931183: "20261208094931183_session_owner.sql",
	20261208095001276: "20261208095001276_report_target_session.sql",
	20261208165929682: "20261208165929682_queued_turn_provider_switch.sql",
	20261208193803682: "20261208193803682_usage_bindings_cdc_state_guard.sql",
	20261209221500000: "20261209221500000_app_settings_claude_in_chrome.sql",
	20261210073958715: "20261210073958715_default_worker_terminate_on_pr_merge.sql",
	20261210221132980: "20261210221132980_session_subagents.sql",
	20261213153049918: "20261213153049918_report_delivered_turn.sql",
	20261213094616272: "20261213094616272_automation_owner.sql",
	20261213124755171: "20261213124755171_conversation_settings_cdc.sql",
	20261213211941578: "20261213211941578_pr_comment_location_cdc.sql",
	20261213213340892: "20261213213340892_pr_check_url_cdc.sql",
	20261214200000000: "20261214200000000_project_repos_columns.sql",
	20261214200100000: "20261214200100000_orchestrator_identity_columns.sql",
	20261214200200000: "20261214200200000_orchestrator_wake_filter.sql",
	20261214200300000: "20261214200300000_orchestrator_watch_conditions.sql",
	20261214200400000: "20261214200400000_worker_silent_stops.sql",
	20261214200500000: "20261214200500000_orchestrator_routine_runs.sql",
	20261214200600000: "20261214200600000_orchestrator_routine_missed.sql",
	20261215065337461: "20261215065337461_reviewer_workspace_checkout.sql",
	20261215102110633: "20261215102110633_orchestrator_wake_outcomes.sql",
	20261215114559574: "20261215114559574_session_reads.sql",
	20261215125113438: "20261215125113438_session_reads_cdc.sql",
	20261216132855659: "20261216132855659_retire_browser_approval_notifications.sql",
	20261216135312664: "20261216135312664_session_engaged_at.sql",
	20261217141834809: "20261217141834809_orchestrator_digest_item_detail.sql",
	20261217160000000: "20261217160000000_orchestrator_blocked_reports.sql",
	20261217205044000: "20261217205044000_read_resolved_notifications.sql",
	20261218190633118: "20261218190633118_agent_accounts_opencode.sql",
	20261219043000000: "20261219043000000_conversation_replaced_approval_mode.sql",
	20261219163000000: "20261219163000000_turn_finished_notifications.sql",
	20261219170000000: "20261219170000000_notifications_revamp.sql",
	20261219190000000: "20261219190000000_orchestrator_notifications.sql",
	20261219200000000: "20261219200000000_pr_facts_covering_indexes.sql",
	20261219210000000: "20261219210000000_drop_bots.sql",
	20261220024236444: "20261220024236444_conversation_turn_model.sql",
	20261220092013000: "20261220092013000_session_started_by_user.sql",
	20261220140754261: "20261220140754261_orchestrator_pr_watches.sql",
	20261220211156101: "20261220211156101_conversation_message_delta_cdc.sql",
	20261220215437495: "20261220215437495_review_surface_and_config_cdc.sql",
	20261221090000000: "20261221090000000_standalone_default.sql",
	20261221150535087: "20261221150535087_session_cloud_origin.sql",
	20261222063955221: "20261222063955221_orchestrator_prompt_launches.sql",
	20261222090000782: "20261222090000782_bot_mentions.sql",
	20261223095155257: "20261223095155257_allow_perplexity_harness.sql",
	20261223150657288: "20261223150657288_session_search_stamp_indexes.sql",
	20261223155716666: "20261223155716666_session_browser_temporary.sql",
	20261224060000000: "20261224060000000_allow_freebuff_harness.sql",
	20261224100449762: "20261224100449762_switch_continue_outcomes.sql",
	20261224165821249: "20261224165821249_orchestrator_open_wakes.sql",
	20261224171214639: "20261224171214639_follow_up_turns.sql",
	20261224200401603: "20261224200401603_transition_message_sender_name.sql",
	20261225053208824: "20261225053208824_artifact_versions_by_artifact_id.sql",
	20261225112603162: "20261225112603162_cloud_session_access.sql",
	20261225195901742: "20261225195901742_session_folders.sql",
	20261225210433599: "20261225210433599_project_default_colors.sql",
	20261226075709114: "20261226075709114_follow_up_requested_by.sql",
	20261226145254391: "20261226145254391_message_sender_host.sql",
	20261227083221414: "20261227083221414_cancelled_moves.sql",
	20261227094250228: "20261227094250228_follow_up_needs_user.sql",
	20261227111242049: "20261227111242049_usage_limit_verification.sql",
	20261227202911000: "20261227202911000_browser_scripts.sql",
	20261228113901318: "20261228113901318_settled_interaction_session_cdc.sql",
	20261228153519405: "20261228153519405_scm_viewer_logins.sql",
	20261228163417316: "20261228163417316_pr_subscriptions.sql",
	20261228171300595: "20261228171300595_account_move_resume.sql",
	20261228190505137: "20261228190505137_review_run_focus.sql",
	20261229090644238: "20261229090644238_session_artifacts_saved_at.sql",
	20261230094706385: "20261230094706385_bot_mentions_cloud.sql",
	20261230100341436: "20261230100341436_retire_claude_setup_tokens.sql",
	20261230100631377: "20261230100631377_conversation_turn_quick_replies.sql",
	20261230102227074: "20261230102227074_automation_login.sql",
	20261230195522143: "20261230195522143_conversation_turns_auth_completed.sql",
	20270101044440402: "20270101044440402_orchestrator_list.sql",
	20270101091029066: "20270101091029066_more_artifacts_setting.sql",
	20270102080116865: "20270102080116865_auto_inject_conflicts.sql",
}

// burnedVersion reports version numbers that must never be (re)used: they
// shipped in a release and were then deleted, so real installs have them
// recorded as applied while this repository ships no file with that number. A
// new file claiming one would be skipped silently there.
//
//   - 22 shipped in a nightly (#2412) and was deleted by the revert.
//
// Beware of the adjacent hazard this cannot catch: at least one field profile
// has versions 40 through 51 recorded as applied by a foreign build
// (#3475/#3476), so migrations numbered up to 0051 are skipped there entirely.
// Any such migration whose schema the generated queries depend on must add a
// schemaRepairs entry in db.go.
func burnedVersion(v int64) bool {
	// 203 was used by the historical Hermes candidate and must not be reused.
	// 20261021083138547 and 20261114173247220 were used by unmerged Docker Agent
	// builds before the migration moved above main's latest version. 216 and
	// 20261114174124485 were Open Interpreter draft numbers for the same reason.
	return v == 22 || v == 203 || v == 20261021083138547 || v == 20261114173247220 ||
		v == 216 || v == 20261114174124485 ||
		// 0207, 20261023182047274 and 20261114174310512 were Mastra Code draft
		// numbers before its migration moved above main's latest version.
		v == 207 || v == 20261023182047274 || v == 20261114174310512 ||
		// 20261107221212658, 20261121170116818 and 20261121170942121 were the
		// session move draft numbers before its migrations moved above main's
		// latest version.
		v == 20261107221212658 || v == 20261121170116818 || v == 20261121170942121 ||
		// 20261125063907001-003 were the session move numbers before main's
		// 20261126154409684 landed below them.
		v == 20261125063907001 || v == 20261125063907002 || v == 20261125063907003 ||
		// 20261127064704491 was the usage CHECK repair's number before main's
		// 20261127085740884 landed below it.
		v == 20261127064704491 ||
		// 20261101115405806 was the turn lineage indexes' draft number, and
		// 20261126084920915 its number before main's 20261126154409684 landed
		// below it.
		v == 20261101115405806 || v == 20261126084920915 ||
		// 20261203003411701, 20261204103338141 and 20261204203649860 were the
		// automation Run now column's numbers before main's 20261203143023430,
		// 20261204164523378 and 20261205090000000 landed above them.
		v == 20261203003411701 || v == 20261204103338141 || v == 20261204203649860 ||
		// 20261203120000000 was the conversation turn-settings CDC migration's
		// number before main's 20261203143023430 through 20261206130229175
		// landed above it, and 20261212092157000 its number before main's
		// later migrations moved it to 20261213124755171.
		v == 20261203120000000 || v == 20261212092157000 ||
		// 20261211201920090 was retire_browser_approval_notifications' draft
		// number before main's 20261215102110633_orchestrator_wake_outcomes.sql
		// landed above it and rebuilt the notifications table.
		v == 20261211201920090 ||
		// 20261217180000000 and 20261218054600000 were drop_bots' draft numbers
		// before main's migrations through 20261219190000000 landed above them.
		v == 20261217180000000 || v == 20261218054600000 ||
		// Draft numbers of the Freebuff harness migration.
		v == 20261216120000000 || v == 20261217225826186 || v == 20261219171000000 ||
		v == 20261219191000000 || v == 20261219201000000 ||
		// 20261229123620967 and 20261231111049027 were more_artifacts_setting's
		// numbers before main's 20261230195522143 and 20270101044440402 landed
		// above them.
		v == 20261229123620967 || v == 20261231111049027
}

// TestMigrationVersionLedger enforces the append-only migration ledger: every
// migration file has exactly one entry in shippedMigrations (adding a
// migration means appending its entry in the same change, where a review can
// see the claimed number), no shipped file is renamed or deleted, and no file
// reuses a burned number. Renumbering or deleting a released migration is what
// produces silently-skipped migrations and unexplainable 500s months later
// (issue #3475).
func TestMigrationVersionLedger(t *testing.T) {
	entries, err := migrationsFS.ReadDir("migrations")
	if err != nil {
		t.Fatalf("read migrations dir: %v", err)
	}

	present := map[int64]string{}
	for _, e := range entries {
		if e.IsDir() {
			continue
		}
		version, err := goose.NumericComponent(e.Name())
		if err != nil {
			t.Errorf("migration %q has no version goose can parse: %v", e.Name(), err)
			continue
		}
		// Two files claiming one number is the failure this ledger exists to
		// prevent, and it is easy to reach from a branch: goose refuses to
		// start at all, so it takes down the daemon rather than one query.
		if other, clash := present[version]; clash {
			t.Errorf("migrations %q and %q both claim version %d: goose refuses to start on a duplicate version",
				other, e.Name(), version)
		}
		present[version] = e.Name()

		if burnedVersion(version) {
			t.Errorf("migration %q claims burned version %d: that number is recorded as applied on real installs, so this file would be skipped silently there; use a fresh number",
				e.Name(), version)
			continue
		}
		shipped, ok := shippedMigrations[version]
		switch {
		case ok && shipped != e.Name():
			t.Errorf("migration version %d was renamed from %q to %q: installs that already applied it will never run the new file", version, shipped, e.Name())
		case !ok:
			t.Errorf("migration %q (version %d) is not in the shippedMigrations ledger; append it in the same change so the claimed number is reviewed",
				e.Name(), version)
		}
	}

	for version, name := range shippedMigrations {
		if _, ok := present[version]; !ok {
			t.Errorf("ledgered migration %q (version %d) was deleted: installs that have not applied it yet will silently miss its schema, and the number is burned for reuse", name, version)
		}
	}
}

func TestReconcileMiMoHarnessConstraintAfterBurnedVersion(t *testing.T) {
	db := openMigratedDatabaseCopy(t, 164)
	if _, err := db.Exec(`INSERT INTO goose_db_version (version_id, is_applied) VALUES (165, 1)`); err != nil {
		t.Fatalf("seed burned MiMo migration: %v", err)
	}
	var schema string
	if err := db.QueryRow(`SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'sessions'`).Scan(&schema); err != nil {
		t.Fatal(err)
	}
	if strings.Contains(schema, "'mimo-code'") {
		t.Fatal("burned migration unexpectedly added MiMo Code")
	}
	if err := migrate(db); err != nil {
		t.Fatalf("migrate burned MiMo profile: %v", err)
	}
	if err := db.QueryRow(`SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'sessions'`).Scan(&schema); err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(schema, "'fx'") || !strings.Contains(schema, "'gemini'") || !strings.Contains(schema, "'mimo-code'") {
		t.Fatalf("repaired sessions constraint lost fx, Gemini, or MiMo Code: %s", schema)
	}
	if err := reconcileHarnessConstraint(db); err != nil {
		t.Fatalf("repeat repair: %v", err)
	}
}

// A concurrently approved branch can claim the next free number first, so this
// branch's migrations have to survive being applied to a database that already
// records a version they never shipped. goose runs with WithAllowMissing, which
// is what makes the resulting gap harmless.
func TestMigrationsApplyOverAForeignInterleavedVersion(t *testing.T) {
	db := openMigratedDatabaseCopy(t, 103)

	// Stand in for the other branch's migration: applied here, absent from this
	// tree, and numbered below everything this branch adds.
	if _, err := db.Exec(
		`INSERT INTO goose_db_version (version_id, is_applied) VALUES (104, 1)`,
	); err != nil {
		t.Fatalf("seed foreign migration: %v", err)
	}

	if err := migrate(db); err != nil {
		t.Fatalf("migrate over a foreign interleaved version: %v", err)
	}
	for table, wantColumns := range expectedUsageTableColumns {
		if got := tableColumns(t, db, table); !reflect.DeepEqual(got, wantColumns) {
			t.Errorf("%s columns = %v, want %v", table, got, wantColumns)
		}
	}
	var duplicates int
	if err := db.QueryRow(`
SELECT COUNT(*) FROM (
    SELECT version_id FROM goose_db_version GROUP BY version_id HAVING COUNT(*) > 1
)`).Scan(&duplicates); err != nil || duplicates != 0 {
		t.Fatalf("duplicate applied versions = %d, err = %v", duplicates, err)
	}
	if err := migrate(db); err != nil {
		t.Fatalf("repeat migration over a foreign interleaved version: %v", err)
	}
}

// TestSessionListSucceedsOnBurnedMigrationHistory reproduces the #3475/#3476
// field profile: goose_db_version already records versions 40 through 51
// (written by a foreign build), so goose silently skips the real
// 0040_add_session_diff_base.sql and the sessions table lacks the diff-base
// columns. Startup schema reconciliation must repair the physical schema so
// the session list works instead of returning 500 INTERNAL_ERROR.
func TestSessionListSucceedsOnBurnedMigrationHistory(t *testing.T) {
	db := openMigratedDatabaseCopy(t, 39) // the real 0040 has not run; diff-base columns are absent
	for v := 40; v <= 51; v++ {
		if _, err := db.Exec(
			`INSERT INTO goose_db_version (version_id, is_applied) VALUES (?, 1)`, v,
		); err != nil {
			t.Fatalf("seed burned version %d: %v", v, err)
		}
	}

	if err := migrate(db); err != nil {
		t.Fatalf("migrate burned profile: %v", err)
	}

	ctx := t.Context()
	store := sqlitestore.NewStore(db, db)
	if _, err := db.Exec(`
INSERT INTO projects (
	id, path, repo_origin_url, display_name, registered_at, config, kind
) VALUES (?, ?, ?, ?, ?, ?, ?)
`,
		"mer",
		`C:\src\mer`,
		"https://example.com/mer.git",
		"Mer",
		"2026-07-23T00:00:00Z",
		`{"worker":{"agent":"claude-code"}}`,
		"single_repo",
	); err != nil {
		t.Fatalf("seed project: %v", err)
	}
	rec := domain.SessionRecord{
		ProjectID: "mer",
		Kind:      domain.KindWorker,
		Harness:   domain.HarnessClaudeCode,
		Activity:  domain.Activity{State: domain.ActivityActive},
		Metadata: domain.SessionMetadata{
			Branch:        "ao/mer-1/root",
			WorkspacePath: `C:\Users\mer\.ao\data\worktrees\mer\mer-1`,
			DiffBaseSHA:   "0f0e0d0c0b0a09080706050403020100ffeeddcc",
			DiffBaseRef:   "refs/remotes/origin/main",
		},
	}
	created, err := store.CreateSession(ctx, rec)
	if err != nil {
		t.Fatalf("create session on repaired schema: %v", err)
	}

	sessions, err := store.ListAllSessions(ctx)
	if err != nil {
		t.Fatalf("session list on burned profile: %v", err)
	}
	if len(sessions) != 1 || sessions[0].ID != created.ID {
		t.Fatalf("sessions = %+v, want the created session", sessions)
	}
	if sessions[0].Metadata.DiffBaseSHA != rec.Metadata.DiffBaseSHA || sessions[0].Metadata.DiffBaseRef != rec.Metadata.DiffBaseRef {
		t.Fatalf("diff base metadata = (%q, %q), want it round-tripped",
			sessions[0].Metadata.DiffBaseSHA, sessions[0].Metadata.DiffBaseRef)
	}
	now := time.Date(2026, 7, 23, 0, 0, 0, 0, time.UTC)
	if err := store.UpsertReview(ctx, domain.Review{
		ID:               "review-1",
		SessionID:        created.ID,
		ProjectID:        "mer",
		Harness:          domain.ReviewerCodex,
		ReviewerHandleID: "review-mer-1",
		AgentSessionID:   "reviewer-native-1",
		CreatedAt:        now,
		UpdatedAt:        now,
	}); err != nil {
		t.Fatalf("upsert review on repaired schema: %v", err)
	}
	review, ok, err := store.GetReviewBySessionAndHarness(ctx, created.ID, domain.ReviewerCodex)
	if err != nil {
		t.Fatalf("get review on repaired schema: %v", err)
	}
	if !ok || review.AgentSessionID != "reviewer-native-1" {
		t.Fatalf("review = %+v, ok=%v, want persisted reviewer native id", review, ok)
	}

	// The repair is idempotent: a second startup on the repaired database (and
	// on any healthy database) is a no-op, never a duplicate-column error.
	if err := migrate(db); err != nil {
		t.Fatalf("repeat migrate on repaired schema: %v", err)
	}
	for table, want := range map[string][]string{
		"sessions":      {"diff_base_sha", "diff_base_ref", "reviewer_harness", "browser_capability_verifier", "auto_inject_review", "auto_inject_ci"},
		"pr":            {"auto_inject_ci"},
		"notifications": {"resolved_at"},
	} {
		for _, column := range want {
			var columns int
			if err := db.QueryRow(
				`SELECT COUNT(*) FROM pragma_table_info(?) WHERE name = ?`, table, column,
			).Scan(&columns); err != nil {
				t.Fatal(err)
			}
			if columns != 1 {
				t.Fatalf("%s.%s count = %d, want exactly 1 after repair", table, column, columns)
			}
		}
	}
}

func TestDefaultWorkerTerminateOnPRMergeMigration(t *testing.T) {
	db := openMigratedDatabaseCopy(t, 20261208193803682)
	const ts = "2026-12-09T00:00:00Z"
	if _, err := db.Exec(`
INSERT INTO projects (id, path, repo_origin_url, display_name, registered_at, config, kind)
VALUES
  ('p1', '/repo/p1', 'https://example.com/p1.git', 'P1', ?, '{"terminateOnPrMerge":false,"autoReview":true}', 'single_repo'),
  ('p2', '/repo/p2', 'https://example.com/p2.git', 'P2', ?, '{"terminateOnPrMerge":true}', 'single_repo')
`, ts, ts); err != nil {
		t.Fatalf("seed projects: %v", err)
	}
	if _, err := db.Exec(`
INSERT INTO sessions (id, project_id, num, kind, harness, activity_state, activity_last_at, is_terminated, terminate_on_pr_merge, created_at, updated_at)
VALUES
  ('w-no-pr',    'p1', 1, 'worker',       'claude-code', 'idle',   ?, 0, 0, ?, ?),
  ('w-open-pr',  'p1', 2, 'worker',       'claude-code', 'idle',   ?, 0, 0, ?, ?),
  ('w-mixed-pr', 'p1', 3, 'worker',       'claude-code', 'idle',   ?, 0, 0, ?, ?),
  ('w-merged',   'p1', 4, 'worker',       'claude-code', 'idle',   ?, 0, 0, ?, ?),
  ('w-archived', 'p1', 5, 'worker',       'claude-code', 'exited', ?, 1, 0, ?, ?),
  ('orch',       'p1', 6, 'orchestrator', 'claude-code', 'idle',   ?, 0, 1, ?, ?)
`, ts, ts, ts, ts, ts, ts, ts, ts, ts, ts, ts, ts, ts, ts, ts, ts, ts, ts); err != nil {
		t.Fatalf("seed sessions: %v", err)
	}
	if _, err := db.Exec(`
INSERT INTO pr (url, session_id, number, pr_state, review_decision, ci_state, mergeability, updated_at, is_merged, is_closed)
VALUES
  ('https://github.com/o/r/pull/1', 'w-open-pr',  1, 'open',   'none', 'unknown', 'unknown', ?, 0, 0),
  ('https://github.com/o/r/pull/2', 'w-mixed-pr', 2, 'merged', 'none', 'unknown', 'unknown', ?, 1, 0),
  ('https://github.com/o/r/pull/3', 'w-mixed-pr', 3, 'open',   'none', 'unknown', 'unknown', ?, 0, 0),
  ('https://github.com/o/r/pull/4', 'w-merged',   4, 'merged', 'none', 'unknown', 'unknown', ?, 1, 0)
`, ts, ts, ts, ts); err != nil {
		t.Fatalf("seed prs: %v", err)
	}

	if err := migrate(db); err != nil {
		t.Fatalf("migrate: %v", err)
	}

	want := map[string]bool{
		"w-no-pr":    true,
		"w-open-pr":  true,
		"w-mixed-pr": true,
		"w-merged":   false,
		"w-archived": false,
		"orch":       false,
	}
	for id, wantFlag := range want {
		var got bool
		if err := db.QueryRow(`SELECT terminate_on_pr_merge FROM sessions WHERE id = ?`, id).Scan(&got); err != nil {
			t.Fatalf("read %s: %v", id, err)
		}
		if got != wantFlag {
			t.Errorf("session %s terminate_on_pr_merge = %v, want %v", id, got, wantFlag)
		}
	}

	var archiveOnMerge bool
	if err := db.QueryRow(`SELECT archive_on_merge FROM app_settings WHERE id = 1`).Scan(&archiveOnMerge); err != nil {
		t.Fatal(err)
	}
	if !archiveOnMerge {
		t.Error("app_settings.archive_on_merge must default to on")
	}

	var p1Cfg, p2Cfg string
	if err := db.QueryRow(`SELECT config FROM projects WHERE id = 'p1'`).Scan(&p1Cfg); err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(p1Cfg, `"terminateOnPrMerge":false`) {
		t.Errorf("p1 explicit false terminateOnPrMerge was removed: %s", p1Cfg)
	}
	if err := db.QueryRow(`SELECT config FROM projects WHERE id = 'p2'`).Scan(&p2Cfg); err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(p2Cfg, "terminateOnPrMerge") {
		t.Errorf("p2 explicit true terminateOnPrMerge was unexpectedly removed: %s", p2Cfg)
	}
}

func TestClaudeLoginUpgrade(t *testing.T) {
	t.Run("acknowledge", func(t *testing.T) { checkClaudeLoginUpgrade(t, false) })
	t.Run("next release", func(t *testing.T) { checkClaudeLoginUpgrade(t, true) })
}
func checkClaudeLoginUpgrade(t *testing.T, expired bool) {
	db := openMigratedDatabaseCopy(t, 20261229090644238)
	if _, err := db.Exec(`
 INSERT INTO projects(id,path,repo_origin_url,display_name,registered_at,config,kind)
 VALUES ('demo','/demo','','Demo',CURRENT_TIMESTAMP,'{"env":{"CLAUDE_CODE_OAUTH_TOKEN":"fixture","ANTHROPIC_API_KEY":"keep"},"other":true}','workspace');
 INSERT INTO workspace_repos(project_id,name,relative_path,registered_at,setup)
 VALUES ('demo','web','web',CURRENT_TIMESTAMP,'{"env":{"claude_code_oauth_token":"fixture","KEEP":"unchanged"}}');
 INSERT INTO agent_accounts(id,provider,home,name,kind,key_hint,created_at)
 VALUES ('saved','claude','/saved','Work','setup_token','hint',CURRENT_TIMESTAMP);
 INSERT INTO agent_account_defaults(provider,account_id) VALUES ('claude','saved');`); err != nil {
		t.Fatal(err)
	}
	if err := migrate(db); err != nil {
		t.Fatal(err)
	}
	store := sqlitestore.NewStore(db, db)
	projects, first, err := store.ClaudeProjectNotices(t.Context(), "1")
	if err != nil || !first || len(projects) != 1 || projects[0] != "demo" {
		t.Fatalf("missing notice: %v", err)
	}
	p, found, err := store.GetProject(t.Context(), "demo")
	if err != nil || !found || len(p.Config.Env) != 1 || p.Config.Env["ANTHROPIC_API_KEY"] != "keep" {
		t.Fatal("project environment was not filtered")
	}
	repos, err := store.ListWorkspaceRepos(t.Context(), "demo")
	if err != nil || len(repos) != 1 || len(repos[0].Setup.Env) != 1 || repos[0].Setup.Env["KEEP"] != "unchanged" {
		t.Fatal("repo environment was not filtered")
	}
	var retained bool
	if err := db.QueryRow(`SELECT json_extract(config,'$.env.CLAUDE_CODE_OAUTH_TOKEN') IS NOT NULL FROM projects WHERE id='demo'`).Scan(&retained); err != nil || !retained {
		t.Fatal("removed before notice")
	}
	if expired {
		ids, first, err := store.ClaudeProjectNotices(t.Context(), "2")
		if err != nil || first || len(ids) != 1 || ids[0] != "demo" {
			t.Fatal("notice lost or repeated on upgrade")
		}
	} else if err := store.AcknowledgeClaudeProjectNotices(t.Context()); err != nil {
		t.Fatal(err)
	}
	var ok bool
	if err := db.QueryRow(`SELECT
 (SELECT kind='subscription' AND key_hint='' AND name='Work' FROM agent_accounts WHERE id='saved')
 AND (SELECT account_id='saved' FROM agent_account_defaults WHERE provider='claude')
 AND (SELECT json_extract(config,'$.env.ANTHROPIC_API_KEY')='keep' AND json_extract(config,'$.other') AND json_extract(config,'$.env.CLAUDE_CODE_OAUTH_TOKEN') IS NULL FROM projects WHERE id='demo')
 AND (SELECT json_extract(setup,'$.env.KEEP')='unchanged' AND json_extract(setup,'$.env.claude_code_oauth_token') IS NULL FROM workspace_repos WHERE name='web')
 AND (SELECT count(*)=2 FROM retired_claude_logins)`).Scan(&ok); err != nil || !ok {
		t.Fatalf("upgrade lost account or environment settings: %v", err)
	}
}
