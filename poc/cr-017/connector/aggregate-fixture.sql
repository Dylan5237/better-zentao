START TRANSACTION;

INSERT IGNORE INTO zt_grouppriv (`group`, module, method)
VALUES (17001, 'product', 'all'), (17001, 'product', 'browse'), (17001, 'productplan', 'browse'),
       (17001, 'project', 'all'), (17001, 'project', 'execution'),
       (17001, 'execution', 'all'), (17001, 'execution', 'task'),
       (17001, 'company', 'browse'), (17001, 'department', 'browse'),
       (17001, 'bug', 'browse'), (17001, 'bug', 'view'),
       (17001, 'my', 'bug'), (17001, 'my', 'requirement'), (17001, 'my', 'contribute'),
       (17001, 'my', 'testtask'), (17001, 'testtask', 'browse');

INSERT IGNORE INTO zt_productplan (id, product, parent, title, `begin`, `end`)
VALUES (17100, 17001, -1, '2026-11 Synthetic L2', '2026-11-01', '2026-11-30');
UPDATE zt_productplan SET parent = 17100 WHERE id = 17101 AND product = 17001;

COMMIT;
