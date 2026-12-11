START TRANSACTION;

INSERT INTO zt_user (account, realname, password, role, visions, visits)
VALUES ('bzt_cr017_employee', 'Synthetic Employee', '__FIXTURE_PASSWORD_HASH__', 'dev', 'rnd', 1),
       ('bzt_cr017_restricted', 'Synthetic Restricted', '__FIXTURE_PASSWORD_HASH__', 'dev', 'rnd', 1),
       ('bzt_cr017_ungrouped', 'Synthetic Ungrouped', '__FIXTURE_PASSWORD_HASH__', 'dev', 'rnd', 1);

INSERT INTO zt_group (id, name, role, acl, vision)
VALUES (17001, 'Synthetic CR017 roles', 'dev', '', 'rnd');
INSERT INTO zt_grouppriv (`group`, module, method)
VALUES (17001, 'my', 'work'), (17001, 'my', 'task'), (17001, 'my', 'story'),
       (17001, 'productplan', 'view'), (17001, 'product', 'view'),
       (17001, 'project', 'view'), (17001, 'execution', 'view'),
       (17001, 'task', 'view'), (17001, 'story', 'view');
INSERT INTO zt_usergroup (account, `group`)
VALUES ('bzt_cr017_employee', 17001), ('bzt_cr017_restricted', 17001);

INSERT INTO zt_product (id, name, code, acl, PO, createdBy, vision)
VALUES (17001, 'Synthetic open', 'cr017-open', 'open', 'bzt_cr017_employee', 'bzt_cr017_employee', 'rnd'),
       (17002, 'Synthetic private', 'cr017-private', 'private', 'bzt_cr017_employee', 'bzt_cr017_employee', 'rnd');

INSERT INTO zt_productplan (id, product, title, `begin`, `end`)
VALUES (17101, 17001, 'Synthetic linked', '2026-11-01', '2026-11-30'),
       (17102, 17002, 'Synthetic private', '2026-11-01', '2026-11-30'),
       (17103, 17001, 'Synthetic wrong product link', '2026-11-01', '2026-11-30'),
       (17104, 17001, 'Synthetic capped', '2026-11-01', '2026-11-30'),
       (17105, 17001, 'Synthetic empty', '2026-11-01', '2026-11-30');

INSERT INTO zt_project
    (id, project, parent, path, grade, name, code, model, type, status, acl, vision, openedBy, multiple, `begin`, `end`)
VALUES
    (17201, 0, 0, ',17201,', 1, 'Synthetic project', 'cr017-project', 'scrum', 'project', 'doing',
     'open', 'rnd', 'bzt_cr017_employee', 1, '2026-11-01', '2026-11-30'),
    (17202, 17201, 17201, ',17201,17202,', 2, 'Synthetic shared sprint', 'cr017-shared', 'scrum', 'sprint', 'doing',
     'open', 'rnd', 'bzt_cr017_employee', 1, '2026-11-01', '2026-11-30'),
    (17203, 17201, 17201, ',17201,17203,', 2, 'Synthetic private sprint', 'cr017-execution', 'scrum', 'sprint', 'doing',
     'private', 'rnd', 'bzt_cr017_employee', 1, '2026-11-01', '2026-11-30');
INSERT INTO zt_projectproduct (project, product, branch)
VALUES (17201, 17001, 0), (17201, 17002, 0),
       (17202, 17001, 0), (17202, 17002, 0), (17203, 17001, 0);
INSERT INTO zt_team (root, type, account)
VALUES (17203, 'execution', 'bzt_cr017_employee');

INSERT INTO zt_story (id, product, title, type, status, assignedTo, openedBy, plan, vision)
VALUES (17301, 17001, 'Synthetic relation story', 'story', 'active', 'bzt_cr017_employee', 'bzt_cr017_employee', '0', 'rnd'),
       (17302, 17002, 'Synthetic restricted story', 'story', 'active', 'bzt_cr017_employee', 'bzt_cr017_employee', '17102', 'rnd'),
       (17303, 17001, 'Synthetic redundant column only', 'story', 'active', 'bzt_cr017_employee', 'bzt_cr017_employee', '17101', 'rnd');
INSERT INTO zt_storyspec (story, version, title, spec)
VALUES (17301, 1, 'Synthetic relation story', 'Synthetic body'),
       (17302, 1, 'Synthetic restricted story', 'Synthetic body'),
       (17303, 1, 'Synthetic redundant column only', 'Synthetic body');
INSERT INTO zt_planstory (plan, story, `order`)
VALUES (17101, 17301, 1), (17102, 17302, 1), (17103, 17302, 1);
INSERT INTO zt_story (id, product, title, type, status, openedBy, vision)
SELECT 18000 + seq, 17001, 'Synthetic row limit story', 'story', 'active', 'bzt_cr017_employee', 'rnd'
FROM seq_1_to_101;
INSERT INTO zt_planstory (plan, story, `order`)
SELECT 17104, 18000 + seq, seq FROM seq_1_to_101;
INSERT INTO zt_projectstory (project, product, branch, story)
VALUES (17201, 17001, 0, 17301), (17201, 17002, 0, 17302),
       (17202, 17001, 0, 17301), (17202, 17002, 0, 17302), (17203, 17001, 0, 17301);

INSERT INTO zt_task (id, project, execution, story, name, type, status, assignedTo, openedBy, vision, deadline)
VALUES (17401, 17201, 17202, 17301, 'Synthetic shared task', 'devel', 'wait', 'bzt_cr017_employee', 'bzt_cr017_employee', 'rnd', '2026-11-30'),
       (17402, 17201, 17203, 17301, 'Synthetic private execution task', 'test', 'wait', 'bzt_cr017_employee', 'bzt_cr017_employee', 'rnd', '2026-11-30'),
       (17403, 17201, 17202, 17302, 'Synthetic unrelated product task', 'devel', 'wait', 'bzt_cr017_employee', 'bzt_cr017_employee', 'rnd', '2026-11-30'),
       (17404, 17201, 17202, 0, 'Synthetic unlinked task', 'devel', 'wait', 'bzt_cr017_employee', 'bzt_cr017_employee', 'rnd', '2026-11-30'),
       (17405, 17201, 17202, 17301, 'Synthetic restricted account task', 'devel', 'wait', 'bzt_cr017_restricted', 'bzt_cr017_employee', 'rnd', '2026-11-30'),
       (17406, 17201, 17203, 17301, 'Synthetic restricted private task', 'test', 'wait', 'bzt_cr017_restricted', 'bzt_cr017_employee', 'rnd', '2026-11-30');
COMMIT;
