CREATE TABLE BATCH_JOB_EXECUTION (
  JOB_EXECUTION_ID INTEGER PRIMARY KEY,
  VERSION INTEGER,
  JOB_INSTANCE_ID INTEGER NOT NULL,
  CREATE_TIME TEXT NOT NULL,
  START_TIME TEXT,
  END_TIME TEXT,
  STATUS TEXT,
  EXIT_CODE TEXT,
  EXIT_MESSAGE TEXT,
  LAST_UPDATED TEXT,
  JOB_CONFIGURATION_LOCATION TEXT,
  FOREIGN KEY (JOB_INSTANCE_ID) REFERENCES BATCH_JOB_INSTANCE (JOB_INSTANCE_ID) DEFERRABLE INITIALLY DEFERRED
);

CREATE TABLE BATCH_JOB_EXECUTION_CONTEXT (
  JOB_EXECUTION_ID INTEGER PRIMARY KEY,
  SHORT_CONTEXT TEXT NOT NULL,
  SERIALIZED_CONTEXT TEXT,
  FOREIGN KEY (JOB_EXECUTION_ID) REFERENCES BATCH_JOB_EXECUTION (JOB_EXECUTION_ID) DEFERRABLE INITIALLY DEFERRED
);

CREATE TABLE BATCH_JOB_EXECUTION_PARAMS (
  JOB_EXECUTION_ID INTEGER NOT NULL,
  PARAMETER_NAME TEXT NOT NULL,
  PARAMETER_TYPE TEXT NOT NULL,
  PARAMETER_VALUE TEXT,
  IDENTIFYING TEXT NOT NULL,
  FOREIGN KEY (JOB_EXECUTION_ID) REFERENCES BATCH_JOB_EXECUTION (JOB_EXECUTION_ID) DEFERRABLE INITIALLY DEFERRED
);

CREATE TABLE BATCH_JOB_EXECUTION_SEQ (
  ID INTEGER NOT NULL,
  UNIQUE_KEY TEXT PRIMARY KEY NOT NULL
);

CREATE TABLE BATCH_JOB_INSTANCE (
  JOB_INSTANCE_ID INTEGER PRIMARY KEY,
  VERSION INTEGER,
  JOB_NAME TEXT NOT NULL,
  JOB_KEY TEXT NOT NULL
);

CREATE TABLE BATCH_JOB_SEQ (
  ID INTEGER NOT NULL,
  UNIQUE_KEY TEXT PRIMARY KEY NOT NULL
);

CREATE TABLE BATCH_STEP_EXECUTION (
  STEP_EXECUTION_ID INTEGER PRIMARY KEY,
  VERSION INTEGER NOT NULL,
  STEP_NAME TEXT NOT NULL,
  JOB_EXECUTION_ID INTEGER NOT NULL,
  CREATE_TIME TEXT NOT NULL,
  START_TIME TEXT,
  END_TIME TEXT,
  STATUS TEXT,
  COMMIT_COUNT INTEGER,
  READ_COUNT INTEGER,
  FILTER_COUNT INTEGER,
  WRITE_COUNT INTEGER,
  READ_SKIP_COUNT INTEGER,
  WRITE_SKIP_COUNT INTEGER,
  PROCESS_SKIP_COUNT INTEGER,
  ROLLBACK_COUNT INTEGER,
  EXIT_CODE TEXT,
  EXIT_MESSAGE TEXT,
  LAST_UPDATED TEXT,
  FOREIGN KEY (JOB_EXECUTION_ID) REFERENCES BATCH_JOB_EXECUTION (JOB_EXECUTION_ID) DEFERRABLE INITIALLY DEFERRED
);

CREATE TABLE BATCH_STEP_EXECUTION_CONTEXT (
  STEP_EXECUTION_ID INTEGER PRIMARY KEY,
  SHORT_CONTEXT TEXT NOT NULL,
  SERIALIZED_CONTEXT TEXT,
  FOREIGN KEY (STEP_EXECUTION_ID) REFERENCES BATCH_STEP_EXECUTION (STEP_EXECUTION_ID) DEFERRABLE INITIALLY DEFERRED
);

CREATE TABLE BATCH_STEP_EXECUTION_SEQ (
  ID INTEGER NOT NULL,
  UNIQUE_KEY TEXT PRIMARY KEY NOT NULL
);

CREATE TABLE chatroom_members (
  chatroom_member_id INTEGER PRIMARY KEY AUTOINCREMENT,
  chatroom_id INTEGER NOT NULL,
  member_id TEXT COLLATE NOCASE NOT NULL,
  chatroom_member_status TEXT NOT NULL DEFAULT 'ACTIVE' CHECK(chatroom_member_status IN ('ACTIVE','LEFT')),
  last_read_chat_id INTEGER,
  FOREIGN KEY (chatroom_id) REFERENCES chatrooms (chatroom_id) DEFERRABLE INITIALLY DEFERRED,
  FOREIGN KEY (member_id) REFERENCES members (member_id) DEFERRABLE INITIALLY DEFERRED
);

CREATE TABLE chatrooms (
  chatroom_id INTEGER PRIMARY KEY AUTOINCREMENT,
  last_chat_content TEXT,
  last_chat_received_at TEXT,
  chatroom_created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%f','now','+9 hours')),
  chatroom_deleted_at TEXT
);

CREATE TABLE chats (
  chat_id INTEGER PRIMARY KEY AUTOINCREMENT,
  sender_id TEXT COLLATE NOCASE,
  chatroom_id INTEGER NOT NULL,
  chat_content TEXT NOT NULL,
  chat_type TEXT NOT NULL DEFAULT 'USER' CHECK(chat_type IN ('USER','SYSTEM')),
  chat_created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%f','now','+9 hours')),
  FOREIGN KEY (chatroom_id) REFERENCES chatrooms (chatroom_id) DEFERRABLE INITIALLY DEFERRED,
  FOREIGN KEY (sender_id) REFERENCES members (member_id) DEFERRABLE INITIALLY DEFERRED
);

CREATE TABLE comment_likes (
  comment_like_id INTEGER PRIMARY KEY AUTOINCREMENT,
  member_id TEXT COLLATE NOCASE NOT NULL,
  comment_id INTEGER NOT NULL,
  comment_like_created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%f','now','+9 hours')),
  FOREIGN KEY (member_id) REFERENCES members (member_id) DEFERRABLE INITIALLY DEFERRED
);

CREATE TABLE comment_report_subjects (
  comment_report_subject_id INTEGER PRIMARY KEY AUTOINCREMENT,
  comment_report_subject_name TEXT NOT NULL
);

CREATE TABLE comment_tags (
  comment_tag_id INTEGER PRIMARY KEY AUTOINCREMENT,
  comment_id INTEGER NOT NULL,
  tagged_member_id TEXT COLLATE NOCASE NOT NULL,
  comment_tag_created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%f','now','+9 hours')),
  FOREIGN KEY (comment_id) REFERENCES comments (comment_id) DEFERRABLE INITIALLY DEFERRED,
  FOREIGN KEY (tagged_member_id) REFERENCES members (member_id) DEFERRABLE INITIALLY DEFERRED
);

CREATE TABLE comments (
  comment_id INTEGER PRIMARY KEY AUTOINCREMENT,
  member_id TEXT COLLATE NOCASE NOT NULL,
  feed_id INTEGER NOT NULL,
  parent_comment_id INTEGER,
  comment_content TEXT NOT NULL,
  comment_likes_cnt INTEGER NOT NULL DEFAULT 0,
  comment_created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%f','now','+9 hours')),
  comment_deleted_at TEXT,
  FOREIGN KEY (member_id) REFERENCES members (member_id) DEFERRABLE INITIALLY DEFERRED,
  FOREIGN KEY (feed_id) REFERENCES feeds (feed_id) DEFERRABLE INITIALLY DEFERRED
);

CREATE TABLE custom_timer_steps (
  custom_timer_steps_id INTEGER PRIMARY KEY AUTOINCREMENT,
  custom_timer_id INTEGER NOT NULL,
  custom_timer_steps_name TEXT,
  custom_timer_steps_order INTEGER NOT NULL,
  custom_timer_steps_time INTEGER NOT NULL,
  custom_timer_steps_created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%f','now','+9 hours')),
  custom_timer_steps_updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%f','now','+9 hours')),
  custom_timer_steps_deleted_at TEXT,
  FOREIGN KEY (custom_timer_id) REFERENCES custom_timers (custom_timer_id) DEFERRABLE INITIALLY DEFERRED
);

CREATE TABLE custom_timers (
  custom_timer_id INTEGER PRIMARY KEY AUTOINCREMENT,
  member_id TEXT COLLATE NOCASE NOT NULL,
  custom_timer_name TEXT,
  custom_timer_created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%f','now','+9 hours')),
  custom_timer_updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%f','now','+9 hours')),
  custom_timer_deleted_at TEXT,
  edited_at INTEGER,
  FOREIGN KEY (member_id) REFERENCES members (member_id) DEFERRABLE INITIALLY DEFERRED
);

CREATE TABLE device_notification_settings (
  setting_id INTEGER PRIMARY KEY AUTOINCREMENT,
  fcm_token_id INTEGER NOT NULL,
  notification_type_id INTEGER NOT NULL,
  is_enabled INTEGER NOT NULL DEFAULT 1,
  updated_at TEXT,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%f','now','+9 hours')),
  FOREIGN KEY (fcm_token_id) REFERENCES fcm_tokens (fcm_token_id) ON DELETE CASCADE DEFERRABLE INITIALLY DEFERRED,
  FOREIGN KEY (notification_type_id) REFERENCES notification_types (notification_type_id) DEFERRABLE INITIALLY DEFERRED
);

CREATE TABLE exercise_locations (
  exercise_location_id INTEGER PRIMARY KEY AUTOINCREMENT,
  member_id TEXT COLLATE NOCASE NOT NULL,
  exercise_location_name TEXT COLLATE NOCASE NOT NULL,
  exercise_location_address TEXT NOT NULL,
  latitude REAL NOT NULL CHECK(latitude BETWEEN -90 AND 90),
  longitude REAL NOT NULL CHECK(longitude BETWEEN -180 AND 180),
  exercise_location_created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%f','now','+9 hours')),
  exercise_location_updated_at TEXT,
  exercise_location_deleted_at TEXT,
  FOREIGN KEY (member_id) REFERENCES members (member_id) DEFERRABLE INITIALLY DEFERRED
);

CREATE TABLE exercise_photo_cleanup (
  exercise_photo_cleanup_id INTEGER PRIMARY KEY AUTOINCREMENT,
  object_key TEXT NOT NULL,
  attempts INTEGER NOT NULL DEFAULT 0,
  next_attempt_at TEXT NOT NULL
);

CREATE TABLE exercise_pictures (
  picture_id INTEGER PRIMARY KEY,
  exercise_id INTEGER NOT NULL,
  FOREIGN KEY (exercise_id) REFERENCES exercises (exercise_id) DEFERRABLE INITIALLY DEFERRED,
  FOREIGN KEY (picture_id) REFERENCES pictures (picture_id) DEFERRABLE INITIALLY DEFERRED
);

CREATE TABLE exercise_receipts (
  exercise_receipt_id INTEGER PRIMARY KEY AUTOINCREMENT,
  member_id TEXT COLLATE NOCASE NOT NULL,
  request_id TEXT NOT NULL,
  operation TEXT NOT NULL,
  exercise_id INTEGER,
  fingerprint TEXT NOT NULL,
  response_json TEXT NOT NULL,
  FOREIGN KEY (member_id) REFERENCES members (member_id) ON DELETE CASCADE DEFERRABLE INITIALLY DEFERRED
);

CREATE TABLE exercise_types (
  exercise_id INTEGER PRIMARY KEY AUTOINCREMENT,
  exercise_name TEXT NOT NULL,
  exercise_type_created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%f','now','+9 hours')),
  exercise_type_deleted_at TEXT,
  exercise_type_image_url TEXT,
  exercise_selection_count INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE exercises (
  exercise_id INTEGER PRIMARY KEY AUTOINCREMENT,
  member_id TEXT COLLATE NOCASE NOT NULL,
  exercise_started_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%f','now','+9 hours')),
  exercise_ended_at TEXT NOT NULL,
  exercise_detail TEXT,
  exercise_title TEXT NOT NULL,
  exercise_personal_type TEXT,
  exercise_created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%f','now','+9 hours')),
  exercise_deleted_at TEXT,
  exercise_location TEXT,
  version INTEGER NOT NULL DEFAULT 0,
  edited_at INTEGER,
  FOREIGN KEY (member_id) REFERENCES members (member_id) DEFERRABLE INITIALLY DEFERRED
);

CREATE TABLE fcm_tokens (
  fcm_token_id INTEGER PRIMARY KEY AUTOINCREMENT,
  member_id TEXT COLLATE NOCASE NOT NULL,
  fcm_token_value TEXT NOT NULL,
  fcm_token_platform TEXT,
  fcm_token_access_mode TEXT,
  fcm_token_user_agent TEXT,
  fcm_token_is_active INTEGER NOT NULL DEFAULT 1,
  fcm_token_activated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%f','now','+9 hours')),
  fcm_token_expired_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%f','now','+9 hours','+30 days')),
  fcm_token_created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%f','now','+9 hours')),
  FOREIGN KEY (member_id) REFERENCES members (member_id) DEFERRABLE INITIALLY DEFERRED
);

CREATE TABLE feed_likes (
  feed_like_id INTEGER PRIMARY KEY AUTOINCREMENT,
  member_id TEXT COLLATE NOCASE NOT NULL,
  feed_id INTEGER NOT NULL,
  feed_like_created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%f','now','+9 hours')),
  FOREIGN KEY (member_id) REFERENCES members (member_id) DEFERRABLE INITIALLY DEFERRED,
  FOREIGN KEY (feed_id) REFERENCES feeds (feed_id) DEFERRABLE INITIALLY DEFERRED
);

CREATE TABLE feed_pictures (
  picture_id INTEGER PRIMARY KEY,
  feed_id INTEGER NOT NULL,
  FOREIGN KEY (feed_id) REFERENCES feeds (feed_id) DEFERRABLE INITIALLY DEFERRED,
  FOREIGN KEY (picture_id) REFERENCES pictures (picture_id) DEFERRABLE INITIALLY DEFERRED
);

CREATE TABLE feed_types (
  feed_type_id INTEGER PRIMARY KEY AUTOINCREMENT,
  feed_type_name TEXT NOT NULL,
  feed_type_desc TEXT NOT NULL,
  feed_type_is_active INTEGER NOT NULL,
  feed_type_created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%f','now','+9 hours')),
  feed_type_updated_at TEXT,
  feed_type_deleted_at TEXT
);

CREATE TABLE feeds (
  feed_id INTEGER PRIMARY KEY AUTOINCREMENT,
  member_id TEXT COLLATE NOCASE NOT NULL,
  feed_type_id INTEGER,
  feed_content TEXT NOT NULL,
  feed_likes_cnt INTEGER NOT NULL DEFAULT 0,
  feed_comments_cnt INTEGER NOT NULL DEFAULT 0,
  feed_created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%f','now','+9 hours')),
  feed_updated_at TEXT,
  feed_deleted_at TEXT,
  FOREIGN KEY (member_id) REFERENCES members (member_id) DEFERRABLE INITIALLY DEFERRED,
  FOREIGN KEY (feed_type_id) REFERENCES feed_types (feed_type_id) DEFERRABLE INITIALLY DEFERRED
);

CREATE TABLE matches (
  match_id INTEGER PRIMARY KEY AUTOINCREMENT,
  requester_id TEXT COLLATE NOCASE NOT NULL,
  receiver_id TEXT COLLATE NOCASE NOT NULL,
  match_status TEXT NOT NULL DEFAULT 'PENDING',
  match_created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%f','now','+9 hours')),
  match_canceled_at TEXT,
  match_handled_at TEXT,
  FOREIGN KEY (requester_id) REFERENCES members (member_id) DEFERRABLE INITIALLY DEFERRED,
  FOREIGN KEY (receiver_id) REFERENCES members (member_id) DEFERRABLE INITIALLY DEFERRED
);

CREATE TABLE member_blocks (
  member_block_id INTEGER PRIMARY KEY AUTOINCREMENT,
  blocker_id TEXT COLLATE NOCASE NOT NULL,
  blocked_id TEXT COLLATE NOCASE NOT NULL,
  member_block_created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%f','now','+9 hours')),
  member_block_deleted_at TEXT,
  FOREIGN KEY (blocked_id) REFERENCES members (member_id) DEFERRABLE INITIALLY DEFERRED,
  FOREIGN KEY (blocker_id) REFERENCES members (member_id) DEFERRABLE INITIALLY DEFERRED
);

CREATE TABLE member_locations (
  member_location_id INTEGER PRIMARY KEY AUTOINCREMENT,
  member_id TEXT COLLATE NOCASE NOT NULL,
  member_location_title TEXT NOT NULL,
  member_location_latitude TEXT NOT NULL,
  member_location_longitude TEXT NOT NULL,
  member_location_address TEXT NOT NULL,
  member_location_created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%f','now','+9 hours')),
  member_location_deleted_at TEXT,
  FOREIGN KEY (member_id) REFERENCES members (member_id) DEFERRABLE INITIALLY DEFERRED
);

CREATE TABLE member_pictures (
  picture_id INTEGER PRIMARY KEY,
  member_id TEXT COLLATE NOCASE NOT NULL,
  member_pictures_name TEXT,
  member_pictures_size INTEGER,
  member_pictures_url TEXT,
  member_pictures_created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%f','now','+9 hours')),
  member_pictures_deleted_at TEXT,
  FOREIGN KEY (member_id) REFERENCES members (member_id) DEFERRABLE INITIALLY DEFERRED,
  FOREIGN KEY (picture_id) REFERENCES pictures (picture_id) DEFERRABLE INITIALLY DEFERRED
);

CREATE TABLE member_report_subjects (
  member_report_subject_id INTEGER PRIMARY KEY AUTOINCREMENT,
  member_report_subject_name TEXT NOT NULL
);

CREATE TABLE member_reports (
  report_id INTEGER PRIMARY KEY,
  member_id TEXT COLLATE NOCASE NOT NULL,
  member_report_subject_id INTEGER NOT NULL,
  FOREIGN KEY (member_report_subject_id) REFERENCES member_report_subjects (member_report_subject_id) DEFERRABLE INITIALLY DEFERRED,
  FOREIGN KEY (report_id) REFERENCES reports (report_id) DEFERRABLE INITIALLY DEFERRED,
  FOREIGN KEY (member_id) REFERENCES members (member_id) DEFERRABLE INITIALLY DEFERRED
);

CREATE TABLE members (
  member_id TEXT COLLATE NOCASE PRIMARY KEY NOT NULL,
  member_picture_id INTEGER,
  member_email TEXT COLLATE NOCASE,
  member_gender TEXT,
  member_bday TEXT,
  member_nickname TEXT COLLATE NOCASE NOT NULL,
  member_desc TEXT,
  member_score INTEGER NOT NULL,
  member_warned_count INTEGER NOT NULL DEFAULT 0,
  member_created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%f','now','+9 hours')),
  member_deleted_at TEXT,
  FOREIGN KEY (member_picture_id) REFERENCES member_pictures (picture_id) DEFERRABLE INITIALLY DEFERRED
);

CREATE TABLE notification_messages (
  message_id INTEGER PRIMARY KEY AUTOINCREMENT,
  message_title TEXT,
  message_body TEXT NOT NULL,
  message_image_url TEXT,
  message_link_url TEXT,
  message_created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%f','now','+9 hours')),
  message_updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%f','now','+9 hours')),
  message_deleted_at TEXT
);

CREATE TABLE notification_scenarios (
  scenario_id INTEGER PRIMARY KEY AUTOINCREMENT,
  scenario_code TEXT NOT NULL,
  scenario_description TEXT NOT NULL,
  scenario_is_enabled INTEGER NOT NULL DEFAULT 1,
  scenario_created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%f','now','+9 hours')),
  scenario_updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%f','now','+9 hours')),
  scenario_deleted_at TEXT
);

CREATE TABLE notification_types (
  notification_type_id INTEGER PRIMARY KEY AUTOINCREMENT,
  notification_type_code TEXT NOT NULL,
  notification_type_category TEXT NOT NULL,
  notification_type_default_enabled INTEGER NOT NULL DEFAULT 1,
  notification_type_is_active INTEGER NOT NULL DEFAULT 1,
  notification_type_created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%f','now','+9 hours'))
);

CREATE TABLE open_chatrooms (
  open_chatroom_id INTEGER PRIMARY KEY AUTOINCREMENT,
  member_id TEXT COLLATE NOCASE NOT NULL,
  open_chatroom_url TEXT,
  open_chatroom_created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%f','now','+9 hours')),
  open_chatroom_updated_at TEXT,
  open_chatroom_deleted_at TEXT,
  member_id_unique_key INTEGER NOT NULL DEFAULT 0,
  open_chatroom_url_unique_key INTEGER NOT NULL DEFAULT 0,
  FOREIGN KEY (member_id) REFERENCES members (member_id) DEFERRABLE INITIALLY DEFERRED
);

CREATE TABLE pictures (
  picture_id INTEGER PRIMARY KEY AUTOINCREMENT,
  picture_name TEXT,
  picture_extension TEXT,
  picture_size INTEGER,
  picture_url TEXT,
  picture_created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%f','now','+9 hours')),
  picture_deleted_at TEXT
);

CREATE TABLE policies (
  policy_id INTEGER PRIMARY KEY AUTOINCREMENT,
  policy_key TEXT COLLATE NOCASE NOT NULL,
  policy_value TEXT,
  policy_unit TEXT,
  policy_description TEXT,
  policy_updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%f','now','+9 hours')),
  policy_created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%f','now','+9 hours'))
);

CREATE TABLE policy_group_mappings (
  mapping_id INTEGER PRIMARY KEY AUTOINCREMENT,
  policy_id INTEGER NOT NULL,
  policy_groups_id INTEGER NOT NULL,
  FOREIGN KEY (policy_id) REFERENCES policies (policy_id) DEFERRABLE INITIALLY DEFERRED,
  FOREIGN KEY (policy_groups_id) REFERENCES policy_groups (policy_groups_id) DEFERRABLE INITIALLY DEFERRED
);

CREATE TABLE policy_groups (
  policy_groups_id INTEGER PRIMARY KEY AUTOINCREMENT,
  policy_groups_name TEXT COLLATE NOCASE NOT NULL,
  policy_groups_created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%f','now','+9 hours')),
  policy_groups_updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%f','now','+9 hours'))
);

CREATE TABLE post_report_subjects (
  post_report_subject_id INTEGER PRIMARY KEY AUTOINCREMENT,
  post_report_subject_name TEXT NOT NULL
);

CREATE TABLE preferred_exercises (
  preferred_exercise_id INTEGER PRIMARY KEY AUTOINCREMENT,
  exercise_id INTEGER NOT NULL,
  member_id TEXT COLLATE NOCASE NOT NULL,
  preferred_exercise_created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%f','now','+9 hours')),
  preferred_exercise_updated_at TEXT DEFAULT (strftime('%Y-%m-%dT%H:%M:%f','now','+9 hours')),
  preferred_exercise_deleted_at TEXT,
  preferred_exercise_skill_level TEXT,
  preferred_exercise_date INTEGER NOT NULL DEFAULT 0,
  FOREIGN KEY (member_id) REFERENCES members (member_id) DEFERRABLE INITIALLY DEFERRED,
  FOREIGN KEY (exercise_id) REFERENCES exercise_types (exercise_id) DEFERRABLE INITIALLY DEFERRED
);

CREATE TABLE reports (
  report_id INTEGER PRIMARY KEY AUTOINCREMENT,
  report_content TEXT,
  report_datetime TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%f','now','+9 hours')),
  report_processing_status TEXT NOT NULL DEFAULT 'PENDING',
  report_processed_at TEXT,
  report_processing_content TEXT
);

CREATE TABLE scenario_message_mappings (
  mapping_id INTEGER PRIMARY KEY AUTOINCREMENT,
  message_id INTEGER NOT NULL,
  scenario_id INTEGER NOT NULL,
  FOREIGN KEY (message_id) REFERENCES notification_messages (message_id) DEFERRABLE INITIALLY DEFERRED,
  FOREIGN KEY (scenario_id) REFERENCES notification_scenarios (scenario_id) DEFERRABLE INITIALLY DEFERRED
);

CREATE TABLE simple_timers (
  simple_timer_id INTEGER PRIMARY KEY AUTOINCREMENT,
  member_id TEXT COLLATE NOCASE NOT NULL,
  simple_timer_time INTEGER,
  simple_timer_created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%f','now','+9 hours')),
  simple_timer_updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%f','now','+9 hours')),
  simple_timer_deleted_at TEXT,
  edited_at INTEGER,
  FOREIGN KEY (member_id) REFERENCES members (member_id) DEFERRABLE INITIALLY DEFERRED
);

CREATE TABLE timer_create_receipts (
  timer_create_receipt_id INTEGER PRIMARY KEY AUTOINCREMENT,
  member_id TEXT COLLATE NOCASE NOT NULL,
  create_request_id TEXT NOT NULL,
  timer_type TEXT NOT NULL,
  timer_id INTEGER NOT NULL,
  updated_at TEXT NOT NULL,
  FOREIGN KEY (member_id) REFERENCES members (member_id) ON DELETE CASCADE DEFERRABLE INITIALLY DEFERRED
);

CREATE TABLE timer_edit_receipts (
  timer_edit_receipt_id INTEGER PRIMARY KEY AUTOINCREMENT,
  member_id TEXT COLLATE NOCASE NOT NULL,
  timer_type TEXT NOT NULL,
  timer_id INTEGER NOT NULL,
  edit_id TEXT NOT NULL,
  operation TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  FOREIGN KEY (member_id) REFERENCES members (member_id) ON DELETE CASCADE DEFERRABLE INITIALLY DEFERRED
);

CREATE TABLE identities (
  subject TEXT PRIMARY KEY NOT NULL,
  member_id TEXT NOT NULL REFERENCES members(member_id) ON DELETE CASCADE
);

CREATE TABLE chat_tickets (
  ticket TEXT PRIMARY KEY NOT NULL,
  chatroom_id INTEGER NOT NULL REFERENCES chatrooms(chatroom_id),
  member_id TEXT NOT NULL REFERENCES members(member_id),
  expires_at INTEGER NOT NULL
);

CREATE TABLE scheduled_runs (job TEXT NOT NULL, run_date TEXT NOT NULL, PRIMARY KEY (job, run_date));

CREATE INDEX BATCH_JOB_EXECUTION_JOB_INST_EXEC_FK ON BATCH_JOB_EXECUTION (JOB_INSTANCE_ID);
CREATE INDEX BATCH_JOB_EXECUTION_PARAMS_JOB_EXEC_PARAMS_FK ON BATCH_JOB_EXECUTION_PARAMS (JOB_EXECUTION_ID);
CREATE UNIQUE INDEX BATCH_JOB_INSTANCE_JOB_INST_UN ON BATCH_JOB_INSTANCE (JOB_NAME, JOB_KEY);
CREATE INDEX BATCH_STEP_EXECUTION_JOB_EXEC_STEP_FK ON BATCH_STEP_EXECUTION (JOB_EXECUTION_ID);
CREATE INDEX chatroom_members_FK_members_TO_chatroom_members_1 ON chatroom_members (member_id);
CREATE UNIQUE INDEX chatroom_members_UQ_chatroom_members_chatroom_member ON chatroom_members (chatroom_id, member_id);
CREATE INDEX chats_FK_chatrooms_TO_chats_1 ON chats (chatroom_id);
CREATE INDEX chats_FK_members_TO_chats_1 ON chats (sender_id);
CREATE INDEX comment_likes_FK_comment_likes_member ON comment_likes (member_id);
CREATE INDEX comment_likes_idx_comment_likes_comment_member ON comment_likes (comment_id, member_id);
CREATE INDEX comment_tags_FK_comment_tags_comment ON comment_tags (comment_id);
CREATE INDEX comment_tags_FK_comment_tags_member ON comment_tags (tagged_member_id);
CREATE INDEX comments_FK_comments_member ON comments (member_id);
CREATE INDEX comments_idx_comments_feed_member ON comments (feed_id, member_id);
CREATE INDEX custom_timer_steps_custom_timer_id ON custom_timer_steps (custom_timer_id);
CREATE INDEX custom_timers_member_id ON custom_timers (member_id);
CREATE INDEX device_notification_settings_fk_settings_to_notification_types ON device_notification_settings (notification_type_id);
CREATE UNIQUE INDEX device_notification_settings_uq_token_and_type ON device_notification_settings (fcm_token_id, notification_type_id);
CREATE INDEX exercise_locations_FK_members_TO_exercise_locations_1 ON exercise_locations (member_id);
CREATE INDEX exercise_photo_cleanup_idx_exercise_cleanup_due ON exercise_photo_cleanup (next_attempt_at);
CREATE UNIQUE INDEX exercise_photo_cleanup_object_key ON exercise_photo_cleanup (object_key);
CREATE INDEX exercise_pictures_FK_ep_exercises ON exercise_pictures (exercise_id);
CREATE UNIQUE INDEX exercise_receipts_uk_exercise_receipt_member_request ON exercise_receipts (member_id, request_id);
CREATE INDEX exercises_FK_ex_member ON exercises (member_id);
CREATE INDEX fcm_tokens_fk_fcm_tokens_to_members ON fcm_tokens (member_id);
CREATE UNIQUE INDEX fcm_tokens_uk_fcm_tokens_value ON fcm_tokens (fcm_token_value);
CREATE INDEX feed_likes_FK_feed_likes_member ON feed_likes (member_id);
CREATE INDEX feed_likes_idx_feed_likes_feed_member ON feed_likes (feed_id, member_id);
CREATE INDEX feed_pictures_FK_feed_pictures_feed ON feed_pictures (feed_id);
CREATE INDEX feeds_FK_feeds_member ON feeds (member_id);
CREATE INDEX feeds_FK_feeds_type ON feeds (feed_type_id);
CREATE INDEX matches_FK_members_TO_matches_1 ON matches (requester_id);
CREATE INDEX matches_FK_members_TO_matches_2 ON matches (receiver_id);
CREATE INDEX member_blocks_FK_mb_blocked ON member_blocks (blocked_id);
CREATE UNIQUE INDEX member_blocks_UQ_member_blocks_blocker_blocked ON member_blocks (blocker_id, blocked_id);
CREATE INDEX member_locations_FK_ml_member ON member_locations (member_id);
CREATE INDEX member_pictures_FK_mp_member ON member_pictures (member_id);
CREATE INDEX member_reports_FK_member_report_subjects_TO_member_reports_1 ON member_reports (member_report_subject_id);
CREATE INDEX member_reports_FK_members_TO_member_reports_1 ON member_reports (member_id);
CREATE INDEX members_FK_member_pictures_TO_members_1 ON members (member_picture_id);
CREATE UNIQUE INDEX members_member_email ON members (member_email);
CREATE UNIQUE INDEX members_member_nickname ON members (member_nickname);
CREATE UNIQUE INDEX notification_types_notification_type_code ON notification_types (notification_type_code);
CREATE UNIQUE INDEX open_chatrooms_UK_active_member_id ON open_chatrooms (member_id, member_id_unique_key);
CREATE UNIQUE INDEX open_chatrooms_UK_active_url ON open_chatrooms (open_chatroom_url, open_chatroom_url_unique_key);
CREATE UNIQUE INDEX policies_policy_key ON policies (policy_key);
CREATE INDEX policy_group_mappings_policy_groups_id ON policy_group_mappings (policy_groups_id);
CREATE INDEX policy_group_mappings_policy_id ON policy_group_mappings (policy_id);
CREATE UNIQUE INDEX policy_groups_policy_groups_name ON policy_groups (policy_groups_name);
CREATE INDEX preferred_exercises_FK_pe_member ON preferred_exercises (member_id);
CREATE INDEX preferred_exercises_FK_pe_type ON preferred_exercises (exercise_id);
CREATE INDEX scenario_message_mappings_fk_map_to_messages ON scenario_message_mappings (message_id);
CREATE INDEX scenario_message_mappings_fk_map_to_scenarios ON scenario_message_mappings (scenario_id);
CREATE INDEX simple_timers_member_id ON simple_timers (member_id);
CREATE UNIQUE INDEX timer_create_receipts_uk_timer_create_receipt_member_request ON timer_create_receipts (member_id, create_request_id);
CREATE UNIQUE INDEX timer_edit_receipts_uk_timer_edit_receipt_request ON timer_edit_receipts (member_id, timer_type, timer_id, edit_id);
CREATE UNIQUE INDEX feed_likes_once ON feed_likes (member_id, feed_id);
CREATE UNIQUE INDEX comment_likes_once ON comment_likes (member_id, comment_id);
CREATE INDEX exercise_locations_geo ON exercise_locations (latitude, longitude) WHERE exercise_location_deleted_at IS NULL;
CREATE INDEX exercises_member_dates ON exercises (member_id, exercise_started_at, exercise_ended_at) WHERE exercise_deleted_at IS NULL;
CREATE INDEX chats_room_cursor ON chats (chatroom_id, chat_id);
CREATE INDEX chat_tickets_expiry ON chat_tickets (expires_at);
