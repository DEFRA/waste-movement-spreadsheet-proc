#!/bin/bash
set -e

mongod --replSet rs0 --bind_ip_all --dbpath /data/db &
MONGO_PID=$!

sleep 3

mongosh --quiet --eval "
  try {
    rs.status();
  } catch(err) {
    if (err.codeName === 'NotYetInitialized') {
      rs.initiate({
        _id: 'rs0',
        members: [{ _id: 0, host: 'mongodb:27017' }]
      });
    }
  }
"

wait $MONGO_PID
