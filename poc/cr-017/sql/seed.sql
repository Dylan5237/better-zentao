-- CR-017 路线 B 隔离 POC 合成数据。账号与对象编号均为合成值。
-- 产品 17001 与计划 17101 与路线 A 的隔离环境口径一致，但本库是独立实例。

INSERT INTO zt_product (id, deleted) VALUES
  (17001, '0'),
  (17002, '0'),
  (17003, '0'),
  (17004, '0'),
  (17005, '0');

INSERT INTO zt_productplan (id, product, branch, deleted) VALUES
  (17101, 17001, 0, '0');

INSERT INTO zt_project (id, project, deleted, vision, status) VALUES
  (17010, 0, '0', 'rnd', 'doing'),
  (17011, 17010, '0', 'rnd', 'doing'),
  (17012, 17010, '0', 'rnd', 'doing'),
  (17013, 17010, '0', 'rnd', 'suspended');

-- 计划 17101 的 12 条需求：研发需求、用户需求、父子、关闭与不同指派人。
INSERT INTO zt_story
  (id, product, branch, status, type, parent, isParent, deleted, assignedTo, vision)
VALUES
  (101, 17001, 0, 'active', 'story', '0', '0', '0', 'acct_bzt_a', 'rnd'),
  (102, 17001, 0, 'active', 'story', '0', '1', '0', '', 'rnd'),
  (103, 17001, 0, 'active', 'story', '102', '0', '0', 'acct_bzt_a', 'rnd'),
  (104, 17001, 0, 'reviewing', 'requirement', '0', '0', '0', '', 'rnd'),
  (105, 17001, 0, 'closed', 'story', '0', '0', '0', '', 'rnd'),
  (106, 17001, 0, 'active', 'story', '0', '0', '0', 'acct_bzt_b', 'rnd'),
  (107, 17001, 0, 'active', 'story', '0', '0', '0', 'acct_bzt_a', 'rnd'),
  (108, 17001, 0, 'draft', 'story', '0', '0', '0', '', 'rnd'),
  (109, 17001, 0, 'active', 'story', '0', '0', '0', '', 'rnd'),
  (110, 17001, 1, 'active', 'story', '0', '0', '0', 'acct_bzt_a', 'rnd'),
  (111, 17001, 0, 'active', 'story', '0', '0', '0', '', 'rnd'),
  (112, 17001, 0, 'active', 'story', '0', '0', '0', '', 'rnd');

INSERT INTO zt_planstory (plan, story, `order`) VALUES
  (17101, 101, 12),
  (17101, 102, 11),
  (17101, 103, 10),
  (17101, 104, 9),
  (17101, 105, 8),
  (17101, 106, 7),
  (17101, 107, 6),
  (17101, 108, 5),
  (17101, 109, 4),
  (17101, 110, 3),
  (17101, 111, 2),
  (17101, 112, 1);

-- 个人任务候选：直派、测试、关闭、他人、无 story、多执行与暂停执行。
INSERT INTO zt_task
  (id, execution, story, status, type, parent, isParent, mode, deadline, deleted, vision, assignedTo)
VALUES
  (201, 17011, 101, 'wait', 'devel', 0, '0', 'single', '2026-12-31', '0', 'rnd', 'acct_bzt_a'),
  (202, 17011, 103, 'doing', 'test', 0, '0', 'single', '2026-12-20', '0', 'rnd', 'acct_bzt_a'),
  (203, 17011, 101, 'closed', 'devel', 0, '0', 'single', '2026-12-01', '0', 'rnd', 'acct_bzt_a'),
  (204, 17011, 101, 'wait', 'devel', 0, '0', 'single', '2026-12-31', '0', 'rnd', 'acct_bzt_b'),
  (205, 17011, 0, 'wait', 'devel', 0, '0', 'single', '2026-12-31', '0', 'rnd', 'acct_bzt_a'),
  (206, 17012, 101, 'wait', 'devel', 0, '0', 'single', '2026-12-15', '0', 'rnd', 'acct_bzt_a'),
  (207, 17013, 101, 'wait', 'devel', 0, '0', 'single', '2026-12-10', '0', 'rnd', 'acct_bzt_a');

-- 产品 17002：3 条已指派研发需求。
INSERT INTO zt_story
  (id, product, branch, status, type, parent, isParent, deleted, assignedTo, vision)
SELECT 2000 + seq, 17002, 0, 'active', 'story', '0', '0', '0', 'acct_bzt_a', 'rnd'
FROM seq_1_to_3;

-- 产品 17003：101 条已指派研发需求，用于 101 行分页哨兵。
INSERT INTO zt_story
  (id, product, branch, status, type, parent, isParent, deleted, assignedTo, vision)
SELECT 3000 + seq, 17003, 0, 'active', 'story', '0', '0', '0', 'acct_bzt_a', 'rnd'
FROM seq_1_to_101;

-- 产品 17004：2,500 条他人需求，用于 ROWS EXAMINED 2,000 的 1931 告警。
INSERT INTO zt_story
  (id, product, branch, status, type, parent, isParent, deleted, assignedTo, vision)
SELECT 4000 + seq, 17004, 0, 'active', 'story', '0', '0', '0', 'acct_bzt_other', 'rnd'
FROM seq_1_to_2500;
