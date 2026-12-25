Item {
	anchors.fill: parent

	// Layout: every card has `pad` on all sides inside (plus its 4 px accent
	// bar on the left) and `gap` between cards.
	readonly property int pad: 16
	readonly property int gap: 10

	// Saved settings, read from the plugin's status object. Reading a value
	// straight off `discovery` gives a function stub, not the value.
	function setting(key, fallback) {
		var list = service.controllers;
		if (list) {
			for (var i = 0; i < list.length; i++) {
				var o = list[i] ? list[i].obj : null;
				if (o && o.isStatus === true) {
					var v = o[key];
					return (v === undefined || v === null || typeof v === "function") ? fallback : v;
				}
			}
		}
		return fallback;
	}

	Column {
		width: 450
		anchors.top: parent.top; anchors.bottom: parent.bottom
		anchors.topMargin: 8; anchors.bottomMargin: pad
		spacing: 0

		// ── Lights and login ──────────────────────────────────────────────
		Item {
			width: 450
			height: lightsCard.height + gap

			Rectangle {
				id: lightsCard
				width: parent.width
				height: lightsCol.height + 2 * pad
				radius: 5
				gradient: Gradient {
					orientation: Gradient.Horizontal
					GradientStop { position: 0.000; color: "#00b4d8" }
					GradientStop { position: 0.009; color: "#00b4d8" }
					GradientStop { position: 0.010; color: "#1e1e1e" }
					GradientStop { position: 1.000; color: "#1e1e1e" }
				}

				Column {
					id: lightsCol
					x: 4 + pad
					y: pad
					width: parent.width - 4 - 2 * pad
					spacing: 8

					Row {
						spacing: 6
						Text { text: "⚡"; font.pixelSize: 13; color: "#00b4d8" }
						Text {
							text: "Tapo Lights (found automatically, direct KLAP)"
							color: theme.primarytextcolor
							font.family: "Poppins"; font.bold: true; font.pixelSize: 13
						}
					}

					Row {
						spacing: 8
						Text {
							text: "LIGHT IPS"; color: "#666"; font.family: "Poppins"
							font.pixelSize: 10; font.letterSpacing: 1; width: 70; height: 28
							verticalAlignment: Text.AlignVCenter
						}
						// Same widths as the password row below: field, Apply under Log in, Scan under Forget.
						Rectangle {
							width: 180; height: 28; radius: 4; color: "#252525"
							border.color: ipsField.activeFocus ? "#00b4d8" : "#383838"; border.width: 1
							TextField {
								id: ipsField
								anchors.fill: parent; leftPadding: 10
								text: String(setting("ipsText", ""))
								// Empty once there is text: this style floats the placeholder above the field.
								placeholderText: text.length > 0 ? "" : "Optional: Scan finds them"
								color: theme.primarytextcolor
								font.family: "Poppins"; font.pixelSize: 12; background: Item {}
							}
						}
						Rectangle {
							width: 66; height: 28; radius: 4
							color: ipsMouse.containsMouse ? "#1a9abf" : "#0d7a9e"
							Text {
								anchors.centerIn: parent; text: "Apply"
								color: "white"; font.family: "Poppins"; font.bold: true; font.pixelSize: 11
							}
							MouseArea {
								id: ipsMouse; anchors.fill: parent
								hoverEnabled: true; cursorShape: Qt.PointingHandCursor
								onClicked: discovery.setDevices(ipsField.text)
							}
						}
						Rectangle {
							width: 72; height: 28; radius: 4
							color: scanMouse.containsMouse ? "#3a3a3a" : "#2a2a2a"
							border.color: "#383838"; border.width: 1
							Text {
								anchors.centerIn: parent; text: "Scan"
								color: theme.primarytextcolor; font.family: "Poppins"; font.pixelSize: 11
							}
							MouseArea {
								id: scanMouse; anchors.fill: parent
								hoverEnabled: true; cursorShape: Qt.PointingHandCursor
								onClicked: discovery.scanNow()
							}
						}
					}

					Row {
						spacing: 8
						Text {
							text: "EMAIL"; color: "#666"; font.family: "Poppins"
							font.pixelSize: 10; font.letterSpacing: 1; width: 70; height: 28
							verticalAlignment: Text.AlignVCenter
						}
						Rectangle {
							width: 326; height: 28; radius: 4; color: "#252525"
							border.color: emailField.activeFocus ? "#00b4d8" : "#383838"; border.width: 1
							TextField {
								id: emailField
								anchors.fill: parent; leftPadding: 10
								// Empty once there is text: this style floats the placeholder above the field.
								placeholderText: text.length > 0 ? "" : "Tapo app email"
								color: theme.primarytextcolor
								font.family: "Poppins"; font.pixelSize: 12; background: Item {}
							}
						}
					}

					Row {
						spacing: 8
						Text {
							text: "PASSWORD"; color: "#666"; font.family: "Poppins"
							font.pixelSize: 10; font.letterSpacing: 1; width: 70; height: 28
							verticalAlignment: Text.AlignVCenter
						}
						Rectangle {
							width: 180; height: 28; radius: 4; color: "#252525"
							border.color: passwordField.activeFocus ? "#00b4d8" : "#383838"; border.width: 1
							TextField {
								id: passwordField
								anchors.fill: parent; leftPadding: 10
								// Empty once there is text: this style floats the placeholder above the field.
								placeholderText: text.length > 0 ? "" : "Tapo app password"
								echoMode: TextInput.Password
								color: theme.primarytextcolor
								font.family: "Poppins"; font.pixelSize: 12; background: Item {}
								onAccepted: loginMouse.logIn()
							}
						}
						Rectangle {
							width: 66; height: 28; radius: 4
							color: loginMouse.containsMouse ? "#1a9abf" : "#0d7a9e"
							Text {
								anchors.centerIn: parent; text: "Log in"
								color: "white"; font.family: "Poppins"; font.bold: true; font.pixelSize: 11
							}
							MouseArea {
								id: loginMouse; anchors.fill: parent
								hoverEnabled: true; cursorShape: Qt.PointingHandCursor
								function logIn() {
									discovery.setLogin(emailField.text, passwordField.text);
									passwordField.text = "";
								}
								onClicked: logIn()
							}
						}
						Rectangle {
							width: 72; height: 28; radius: 4
							color: forgetMouse.containsMouse ? "#3a3a3a" : "#2a2a2a"
							border.color: "#383838"; border.width: 1
							Text {
								anchors.centerIn: parent; text: "Forget"
								color: theme.primarytextcolor; font.family: "Poppins"; font.pixelSize: 11
							}
							MouseArea {
								id: forgetMouse; anchors.fill: parent
								hoverEnabled: true; cursorShape: Qt.PointingHandCursor
								onClicked: discovery.forgetLogin()
							}
						}
					}
				}
			}
		}

		// ── Render tuning ─────────────────────────────────────────────────
		Item {
			width: 450
			height: renderCard.height + gap

			Rectangle {
				id: renderCard
				width: parent.width
				height: renderCol.height + 2 * pad
				radius: 5
				gradient: Gradient {
					orientation: Gradient.Horizontal
					GradientStop { position: 0.000; color: "#7b5ea7" }
					GradientStop { position: 0.009; color: "#7b5ea7" }
					GradientStop { position: 0.010; color: "#1e1e1e" }
					GradientStop { position: 1.000; color: "#1e1e1e" }
				}

				Column {
					id: renderCol
					x: 4 + pad
					y: pad
					width: parent.width - 4 - 2 * pad
					spacing: 8

					Row {
						spacing: 6
						Text { text: "🎞"; font.pixelSize: 13; color: "#7b5ea7" }
						Text {
							text: "Rendering"
							color: theme.primarytextcolor
							font.family: "Poppins"; font.bold: true; font.pixelSize: 13
						}
					}

					Row {
						spacing: 8
						Text {
							text: "FRAME SKIP"; color: "#666"; font.family: "Poppins"
							font.pixelSize: 10; font.letterSpacing: 1; width: 82; height: 28
							verticalAlignment: Text.AlignVCenter
						}
						Rectangle {
							width: 56; height: 28; radius: 4; color: "#252525"
							border.color: frameSkipField.activeFocus ? "#7b5ea7" : "#383838"; border.width: 1
							TextField {
								id: frameSkipField
								anchors.fill: parent; leftPadding: 10
								text: String(setting("frameSkip", 6))
								color: theme.primarytextcolor
								font.family: "Poppins"; font.pixelSize: 12; background: Item {}
								validator: IntValidator { bottom: 1; top: 30 }
							}
						}
						Text {
							text: "up to ~" + Math.round(30 / Math.max(1, parseInt(frameSkipField.text || "6"))) + "/s (light: ~3/s)"
							color: "#7b5ea7"; font.family: "Poppins"; font.pixelSize: 11
							height: 28; verticalAlignment: Text.AlignVCenter
						}
					}

					Row {
						spacing: 8
						Text {
							text: "MIN DELTA"; color: "#666"; font.family: "Poppins"
							font.pixelSize: 10; font.letterSpacing: 1; width: 82; height: 28
							verticalAlignment: Text.AlignVCenter
						}
						Rectangle {
							width: 56; height: 28; radius: 4; color: "#252525"
							border.color: minDeltaField.activeFocus ? "#7b5ea7" : "#383838"; border.width: 1
							TextField {
								id: minDeltaField
								anchors.fill: parent; leftPadding: 10
								text: String(setting("minDelta", 3))
								color: theme.primarytextcolor
								font.family: "Poppins"; font.pixelSize: 12; background: Item {}
								validator: IntValidator { bottom: 0; top: 100 }
							}
						}
						Text {
							text: "HSV threshold (0 = always send)"
							color: "#555"; font.family: "Poppins"; font.pixelSize: 11
							height: 28; verticalAlignment: Text.AlignVCenter
						}
					}
				}

				// Apply button pinned to bottom-right of the card
				Rectangle {
					width: 66; height: 28; radius: 4
					anchors.right: parent.right; anchors.bottom: parent.bottom
					anchors.margins: pad   // lines up with the last row
					color: renderMouse.containsMouse ? "#9370c4" : "#6a4f91"
					Text {
						anchors.centerIn: parent; text: "Apply"
						color: "white"; font.family: "Poppins"; font.bold: true; font.pixelSize: 11
					}
					MouseArea {
						id: renderMouse; anchors.fill: parent
						hoverEnabled: true; cursorShape: Qt.PointingHandCursor
						onClicked: discovery.setRenderConfig(frameSkipField.text, minDeltaField.text)
					}
				}
			}
		}

		// ── Section header ────────────────────────────────────────────────
		Item {
			width: 450
			height: 30

			Text {
				id: sectionLabel
				text: "STATUS AND LIGHTS"
				color: "#555"; font.family: "Poppins"; font.pixelSize: 10; font.letterSpacing: 1.5
				anchors.verticalCenter: parent.verticalCenter; x: 2
			}
			Rectangle {
				height: 1; color: "#333"
				anchors.left: sectionLabel.right; anchors.leftMargin: 10
				anchors.right: parent.right; anchors.verticalCenter: parent.verticalCenter
			}
		}

		// ── Discovered devices ────────────────────────────────────────────
		ListView {
			id: controllerList
			model: service.controllers
			width: 450
			height: parent.height - y   // the rest of the page
			clip: true

			ScrollBar.vertical: ScrollBar {
				anchors.right: parent.right; width: 10
				visible: parent.height < parent.contentHeight
				policy: ScrollBar.AlwaysOn
				contentItem: Rectangle { radius: parent.width / 2; color: theme.scrollBar }
			}

			delegate: Item {
				width: 450
				property var dev: model.modelData.obj
				// A property a device doesn't have reads as a function stub (truthy),
				// so compare with === true.
				property bool isStatus: dev.isStatus === true
				height: (isStatus ? statusCard.height : deviceCard.height) + gap

				// The status lines (login and each IP).
				Rectangle {
					id: statusCard
					visible: isStatus
					width: parent.width
					height: statusText.contentHeight + 2 * pad
					radius: 5
					color: "#1e1e1e"
					Text {
						id: statusText
						x: 4 + pad; y: pad
						width: parent.width - 4 - 2 * pad
						wrapMode: Text.WordWrap
						lineHeight: 1.2
						text: isStatus ? (dev.lines || []).join("\n") : ""
						color: "#aaa"; font.family: "Poppins"; font.pixelSize: 11
					}
				}

				Rectangle {
					id: deviceCard
					visible: !isStatus
					width: parent.width
					height: deviceCol.height + 2 * pad
					radius: 5
					gradient: Gradient {
						orientation: Gradient.Horizontal
						GradientStop { position: 0.000; color: "#29b6a8" }
						GradientStop { position: 0.009; color: "#29b6a8" }
						GradientStop { position: 0.010; color: "#1e1e1e" }
						GradientStop { position: 1.000; color: "#1e1e1e" }
					}

					Column {
						id: deviceCol
						x: 4 + pad; y: pad
						width: parent.width - 4 - 2 * pad
						spacing: 6

						Row {
							spacing: 8
							Text {
								text: dev.name || ""
								color: theme.primarytextcolor
								font.family: "Poppins"; font.bold: true; font.pixelSize: 15
							}
							Rectangle {
								radius: 3; color: "#1a3a40"
								width: typeLabel.width + 12; height: 18
								anchors.verticalCenter: parent.verticalCenter
								Text {
									id: typeLabel
									text: (dev.deviceType || "").toUpperCase()
									color: "#29b6a8"; font.family: "Poppins"; font.bold: true
									font.pixelSize: 10; font.letterSpacing: 0.5; anchors.centerIn: parent
								}
							}
						}

						Column {
							spacing: 2
							Text { text: dev.ip || ""; color: "#888"; font.family: "Poppins"; font.pixelSize: 11 }
							Text { text: "direct over KLAP, no bridge"; color: "#666"; font.family: "Poppins"; font.pixelSize: 11 }
						}
					}

					Rectangle {
						width: 6; height: 6; radius: 3; color: "#29b6a8"; opacity: 0.6
						anchors.right: parent.right; anchors.top: parent.top; anchors.margins: pad
					}
				}
			}
		}
	}
}
