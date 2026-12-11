// Must load before anything that calls crypto.getRandomValues (Segment's uuid).
import "react-native-get-random-values";
import { registerRootComponent } from "expo";

import App from "./App";

registerRootComponent(App);
