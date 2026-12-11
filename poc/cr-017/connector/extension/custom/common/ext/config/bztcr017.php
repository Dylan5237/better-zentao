<?php

/* The REST router checks these aliases before loading the controller extension. */
$config->my ??= new stdClass();
$config->my->groupPrivs['bztcr017'] = 'work';
$config->productplan ??= new stdClass();
$config->productplan->groupPrivs['bztcr017'] = 'view';
