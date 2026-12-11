<?php

class myMy extends my
{
    public function bztcr017()
    {
        require_once dirname(__DIR__, 3) . '/bztcr017/read.php';
        BztCr017Read::run($this->app, 'my', 'work');
    }
}
