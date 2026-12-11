<?php
declare(strict_types=1);

final class BztCr017Withheld extends RuntimeException
{
}

final class BztCr017Read
{
    private const MAX_ROWS = 100;
    private const MAX_BYTES = 196608;
    private const MAX_NS = 1250000000;

    public static function run(object $app, string $module, string $nativeMethod): void
    {
        $started = hrtime(true);
        header('Cache-Control: no-store, private');
        try {
            $params = self::parameters($app, $module);
            $account = self::account($app);
            $product = (int) $params['productId'];
            self::checkDeployment($app);
            self::checkProduct($app, $product, $module, $nativeMethod);
            $aclTime = self::aclTime($app);
            /* The API router stores model names as properties. Loading user through
               the controller keeps the native request identity at app->user. */
            $rights = $app->control->loadModel('user')->authorize($account);
            if ($rights !== $app->user->rights) self::withhold(403, 'native_feature_policy_changed');

            if ($module === 'productplan') {
                $plan = (int) $params['planId'];
                $scope = ['productId' => $product, 'planId' => $plan];
                $coverage = 'planStories';
                $read = static fn(): array => self::plan($app, $product, $plan);
            } else {
                $kind = $params['kind'];
                $scope = ['productId' => $product, 'kind' => $kind];
                $coverage = $kind === 'task' ? 'directAssignedStoryLinkedTasks' : 'directAssignedStories';
                $read = $kind === 'task'
                    ? static fn(): array => ['rows' => self::tasks($app, $product, $account)]
                    : static fn(): array => ['rows' => self::stories($app, $product, $account)];
            }

            $slice = $read();
            self::revalidate($app, $account, $aclTime, $rights);
            if (hrtime(true) - $started > self::MAX_NS) self::withhold(503, 'read_time_budget');
            if ($slice !== $read()) self::withhold(409, 'read_scope_changed');
            self::checkAuthorizationRevision($app, $account, $aclTime, $rights);
            self::checkProduct($app, $product, $module, $nativeMethod);
            $rows = $slice['rows'];
            if ($coverage === 'directAssignedStoryLinkedTasks') {
                $rows = self::visibleTasks($app, $rows);
            }
            if (hrtime(true) - $started > self::MAX_NS) {
                self::withhold(503, 'read_time_budget');
            }
            $result = ['version' => 1, 'completeness' => 'complete', 'coverage' => $coverage,
                       'scope' => $scope, 'rows' => $rows];
            if (strlen(json_encode($result, JSON_HEX_TAG | JSON_THROW_ON_ERROR)) > self::MAX_BYTES) {
                self::withhold(503, 'response_budget');
            }
            $status = 200;
        } catch (BztCr017Withheld $error) {
            $status = $error->getCode();
            $result = self::gap($error->getMessage());
        } catch (Throwable) {
            $status = 503;
            $result = self::gap('read_unavailable');
        }

        if ($app->apiVersion !== 'v2') {
            http_response_code(404);
            return;
        }
        http_response_code($status);
        header('Content-Type: application/json');
        throw EndResponseException::create(json_encode($result, JSON_HEX_TAG | JSON_THROW_ON_ERROR));
    }

    private static function parameters(object $app, string $module): array
    {
        $uri = parse_url($_SERVER['REQUEST_URI'] ?? '', PHP_URL_PATH);
        if ($app->apiVersion !== 'v2' || !is_string($uri)
            || !str_ends_with($uri, "/api.php/v2/$module/bztcr017")) {
            self::withhold(404, 'route_unavailable');
        }
        if (($_SERVER['REQUEST_METHOD'] ?? '') !== 'GET') {
            self::withhold(405, 'method_not_allowed');
        }
        if (!empty($_SERVER['HTTP_COOKIE']) || !empty($_SERVER['CONTENT_LENGTH'])
            || !empty($_SERVER['HTTP_TRANSFER_ENCODING'])) {
            self::withhold(400, 'invalid_request');
        }
        $query = $_SERVER['QUERY_STRING'] ?? '';
        if (strlen($query) > 64) self::withhold(400, 'invalid_request');
        $pairs = explode('&', $query);
        $patterns = $module === 'productplan'
            ? ['productId' => '[1-9][0-9]{0,9}', 'planId' => '[1-9][0-9]{0,9}']
            : ['productId' => '[1-9][0-9]{0,9}', 'kind' => 'story|task'];
        $params = [];
        foreach ($pairs as $pair) {
            [$key, $value] = array_pad(explode('=', $pair, 2), 2, '');
            if (!isset($patterns[$key]) || isset($params[$key])
                || !preg_match('/\A(?:' . $patterns[$key] . ')\z/', $value)
                || (str_ends_with($key, 'Id') && (int) $value > 4294967295)) {
                self::withhold(400, 'invalid_request');
            }
            $params[$key] = $value;
        }
        if (count($params) !== count($patterns)) self::withhold(400, 'invalid_request');
        return $params;
    }

    private static function account(object $app): string
    {
        $token = $_SERVER['HTTP_TOKEN'] ?? '';
        $user = $app->user ?? null;
        if (!preg_match('/\A[a-zA-Z0-9,-]{16,128}\z/', $token)
            || !hash_equals(session_id(), $token)
            || empty($user->id) || empty($user->account) || $user->account === 'guest') {
            self::withhold(401, 'native_token_required');
        }
        if (!empty($user->admin) || commonModel::isTutorialMode()) {
            self::withhold(403, 'ordinary_employee_required');
        }
        return $user->account;
    }

    private static function checkDeployment(object $app): void
    {
        if ($app->config->edition !== 'open' || $app->config->version !== '22.6'
            || $app->config->vision !== 'rnd' || $app->config->db->driver !== 'mysql'
            || !empty($app->slaveDBH)) {
            self::withhold(503, 'unsupported_runtime');
        }
    }

    private static function checkProduct(object $app, int $product, string $module, string $method): void
    {
        if (!commonModel::getUserPriv($module, $method)) self::withhold(403, 'native_feature_denied');
        if (!$app->control->loadModel('product')->checkPriv($product)) self::withhold(403, 'native_product_denied');
        $table = TABLE_PRODUCT;
        if (!self::query($app, "SELECT id FROM $table WHERE id = ? AND deleted = '0' AND vision = 'rnd'", [$product])) {
            self::withhold(404, 'scope_unavailable');
        }
    }

    private static function aclTime(object $app): string
    {
        $value = $app->control->loadModel('setting')->getItem('owner=system&module=common&section=userview&key=relatedTablesUpdateTime');
        if (!ctype_digit($value)) self::withhold(503, 'native_acl_unavailable');
        return $value;
    }

    private static function revalidate(object $app, string $account, string $aclTime, array $rights): void
    {
        $table = TABLE_USER;
        $rows = self::query($app, "SELECT id, visions FROM $table WHERE account = ? AND deleted = '0'", [$account]);
        $userModel = $app->control->loadModel('user');
        if (count($rows) !== 1) self::withhold(403, 'native_account_inactive');
        if ((int) $rows[0]['id'] !== (int) $app->user->id) self::withhold(403, 'native_account_id_changed');
        if (!in_array('rnd', explode(',', $rows[0]['visions']), true)) self::withhold(403, 'native_account_vision_changed');
        if ($userModel->checkLocked($account)) self::withhold(403, 'native_account_locked');
        self::checkAuthorizationRevision($app, $account, $aclTime, $rights);
        $view = $userModel->grantUserView($account, $rights['acls']);
        foreach (['products', 'projects', 'sprints'] as $kind) {
            if ($view->$kind !== $app->user->view->$kind) self::withhold(403, 'native_object_policy_changed');
        }
    }

    private static function checkAuthorizationRevision(object $app, string $account, string $aclTime, array $rights): void
    {
        if ($rights !== $app->control->loadModel('user')->authorize($account)) {
            self::withhold(403, 'native_feature_policy_changed');
        }
        if (self::aclTime($app) !== $aclTime) self::withhold(403, 'native_object_policy_changed');
    }

    private static function plan(object $app, int $product, int $plan): array
    {
        $plans = TABLE_PRODUCTPLAN;
        $stories = TABLE_STORY;
        $links = TABLE_PLANSTORY;
        $projection = 'p.branch AS planBranch, s.id, s.product, s.branch, s.type, s.status, s.parent, s.isParent,
                       s.title, s.category, s.module, s.openedBy, s.assignedTo, s.closedReason, s.deleted,
                       parent.type AS parentType,
                       IF(s.parent > 0 AND parent.id IS NULL, 1, 0) AS parentMismatch';
        /* Start at the plan's relation index, including when every link is stale. */
        $rows = self::query($app, "SELECT $projection
            FROM $plans p
            LEFT JOIN ($links l FORCE INDEX (plan_story)
                STRAIGHT_JOIN $stories s ON s.id = l.story AND s.deleted = '0') ON l.plan = p.id
            LEFT JOIN $stories parent ON parent.id = s.parent
                AND parent.product = p.product AND parent.branch = s.branch AND parent.deleted = '0'
                AND FIND_IN_SET('rnd', parent.vision)
            WHERE p.id = ? AND p.product = ? AND p.deleted = '0'
            ORDER BY l.`order` DESC, s.id DESC", [$plan, $product]);
        if (!$rows) self::withhold(404, 'scope_unavailable');
        $branch = (int) $rows[0]['planBranch'];
        if ((int) $rows[0]['id'] === 0) return ['branch' => $branch, 'rows' => []];

        foreach ($rows as &$row) {
            if ((int) $row['product'] !== $product || ($branch && (int) $row['branch'] !== $branch)) {
                self::withhold(409, 'plan_scope_mismatch');
            }
            unset($row['planBranch']);
        }
        unset($row);
        return ['branch' => $branch, 'rows' => self::projectWithParents($rows)];
    }

    private static function stories(object $app, int $product, string $account): array
    {
        if (!commonModel::getUserPriv('story', 'view')) self::withhold(403, 'native_feature_denied');
        $stories = TABLE_STORY;
        $products = TABLE_PRODUCT;
        $rows = self::query($app, "SELECT s.id, s.product, s.branch, s.type, s.status, s.parent, s.isParent,
                parent.type AS parentType, IF(s.parent > 0 AND parent.id IS NULL, 1, 0) AS parentMismatch
            FROM $stories s JOIN $products p ON p.id = s.product AND p.shadow = 0 AND p.deleted = '0'
            LEFT JOIN $stories parent ON parent.id = s.parent AND parent.product = s.product
                AND parent.branch = s.branch AND parent.deleted = '0' AND FIND_IN_SET('rnd', parent.vision)
            WHERE s.product = ? AND s.assignedTo = ? AND s.deleted = '0' AND s.type = 'story'
                AND FIND_IN_SET('rnd', s.vision) ORDER BY s.id DESC", [$product, $account]);
        return self::projectWithParents($rows);
    }

    private static function tasks(object $app, int $product, string $account): array
    {
        if (!commonModel::getUserPriv('task', 'view') || !commonModel::getUserPriv('story', 'view')) {
            self::withhold(403, 'native_feature_denied');
        }
        $tasks = TABLE_TASK;
        $stories = TABLE_STORY;
        $projects = TABLE_PROJECT;
        $projectProducts = TABLE_PROJECTPRODUCT;
        $projectStories = TABLE_PROJECTSTORY;
        $visibleExecutions = $app->user->view->sprints;
        $visibleProjects = $app->user->view->projects;
        if (strlen($visibleExecutions) > 8192 || strlen($visibleProjects) > 8192) {
            self::withhold(503, 'native_scope_budget');
        }
        $rows = self::query($app, "SELECT t.id, s.product, s.branch, t.project, t.execution, t.story,
                t.type, t.status, t.parent, t.isParent, t.mode, t.deadline,
                IF(t.parent > 0 AND (pt.id IS NULL OR parentStory.id IS NULL OR parentLink.story IS NULL),
                   1, 0) AS parentMismatch
            FROM $tasks t
            JOIN $projects e ON e.id = t.execution AND e.project = t.project AND e.deleted = '0'
            JOIN $projects p ON p.id = e.project AND p.type = 'project' AND p.deleted = '0'
            JOIN $stories s ON s.id = t.story AND s.deleted = '0' AND s.type = 'story'
            JOIN $projectStories ps ON ps.project = e.id AND ps.story = s.id
                AND ps.product = s.product AND ps.branch = s.branch
            JOIN $projectProducts pp ON pp.project = e.id AND pp.product = s.product AND pp.branch = s.branch
            LEFT JOIN $tasks pt ON pt.id = t.parent AND pt.execution = t.execution AND pt.project = t.project
                AND pt.deleted = '0' AND pt.vision = 'rnd'
            LEFT JOIN $stories parentStory ON parentStory.id = pt.story AND parentStory.product = s.product
                AND parentStory.branch = s.branch AND parentStory.deleted = '0' AND parentStory.type = 'story'
                AND FIND_IN_SET('rnd', parentStory.vision)
            LEFT JOIN $projectStories parentLink ON parentLink.project = e.id AND parentLink.story = parentStory.id
                AND parentLink.product = s.product AND parentLink.branch = s.branch
            WHERE s.product = ? AND t.assignedTo = ? AND t.deleted = '0'
                AND FIND_IN_SET(t.execution, ?) AND FIND_IN_SET(t.project, ?)
                AND t.mode = '' AND t.module = 0 AND t.vision = 'rnd' AND e.vision = 'rnd'
                AND FIND_IN_SET('rnd', s.vision) AND (e.status <> 'suspended' OR p.status <> 'suspended')
                AND t.status NOT IN ('closed', 'cancel') ORDER BY t.id DESC",
            [$product, $account, $visibleExecutions, $visibleProjects]);
        return self::projectWithParents($rows);
    }

    private static function visibleTasks(object $app, array $rows): array
    {
        $project = $app->control->loadModel('project');
        $execution = $app->control->loadModel('execution');
        return array_values(array_filter($rows, static fn(array $row): bool =>
            $project->checkPriv($row['project']) && $execution->checkPriv($row['execution'])));
    }

    private static function query(object $app, string $sql, array $params): array
    {
        $limit = self::MAX_ROWS + 1;
        try {
            $statement = $app->dbh->prepare("SET STATEMENT max_statement_time=0.6, lock_wait_timeout=1
                FOR $sql LIMIT $limit ROWS EXAMINED 2000");
            if (!$statement->execute($params)) self::withhold(503, 'read_unavailable');
            $rows = $statement->fetchAll(PDO::FETCH_ASSOC);
            $statement->closeCursor();
        } catch (PDOException $error) {
            if (in_array((int) ($error->errorInfo[1] ?? 0), [1205, 1969], true)) {
                self::withhold(503, 'read_time_budget');
            }
            throw $error;
        }
        $warnings = $app->dbh->query('SHOW WARNINGS');
        if (!$warnings || $warnings->fetch(PDO::FETCH_ASSOC) || count($rows) > self::MAX_ROWS) {
            self::withhold(503, 'read_row_budget_or_warning');
        }
        return $rows;
    }

    private static function project(array $row): array
    {
        foreach (['id', 'product', 'branch', 'parent', 'project', 'execution', 'story', 'module'] as $field) {
            if (array_key_exists($field, $row)) $row[$field] = (int) $row[$field];
        }
        $row['isParent'] = (bool) $row['isParent'];
        if (isset($row['deleted'])) $row['deleted'] = (bool) $row['deleted'];
        return $row;
    }

    private static function projectWithParents(array $rows): array
    {
        $projected = [];
        foreach ($rows as $row) {
            $parentType = $row['parentType'] ?? '';
            $storyParent = array_key_exists('parentType', $row) && (int) $row['parent'] > 0;
            if ((int) $row['parentMismatch'] !== 0 || ($storyParent
                && (!in_array($parentType, ['story', 'requirement', 'epic'], true)
                    || !commonModel::getUserPriv($parentType, 'view')))) {
                self::withhold(409, 'parent_scope_unproven');
            }
            unset($row['parentMismatch'], $row['parentType']);
            $projected[] = self::project($row);
        }
        return $projected;
    }

    private static function gap(string $reason): array
    {
        return ['version' => 1, 'completeness' => 'partial', 'gaps' => [$reason], 'rows' => []];
    }

    private static function withhold(int $status, string $reason): never
    {
        throw new BztCr017Withheld($reason, $status);
    }
}
